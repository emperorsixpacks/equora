/**
 * Read-only check of every Kamino route in the registry with the official SDK (plan V2 §3.2 steps 1-3).
 * Signs nothing. Writes evidence/kamino-routes.json.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { address, createSolanaRpc } from "@solana/kit";
import { kaminoRoutes, KLEND_PROGRAM, XSTOCKS_MARKET } from "../packages/config/src/markets";
import { createKaminoReader } from "../packages/lending/src/kamino";

const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
const failures: string[] = [];
const check = (ok: boolean, label: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures.push(label);
};

const marketAccount = await rpc.getAccountInfo(address(XSTOCKS_MARKET), { encoding: "base64" }).send();
check(marketAccount.value?.owner === KLEND_PROGRAM, `xStocks market is owned by K-Lend (${marketAccount.value?.owner})`);

const reader = createKaminoReader({ rpc, routes: kaminoRoutes });
const snaps = await reader.snapshots(); // throws on any registry mismatch: address, market, mint, decimals, native USDC
check(true, "every reserve, mint and decimal count matches the registry");
const slot = snaps[0]!.slot;
console.log(`slot ${slot}`);

// The plan's evidence file, for drift: LTV settings changing is a reason to review, not to auto-update.
const prior = JSON.parse(readFileSync("evidence/kamino-mainnet-2026-12-24.json", "utf8")) as { reserves: { reserve: string; ltv_pct: number; liquidation_pct: number }[] };
const priorOf = (reserve: string) => prior.reserves.find((r) => r.reserve === reserve);

const routes = [];
for (const r of kaminoRoutes) {
  const s = snaps.find((x) => x.routeId === r.routeId)!;
  const c = s.collateral;
  console.log(`\n${r.collateral.symbol}  ${r.state}  reserve ${r.collateral.reserve}`);
  const was = priorOf(r.collateral.reserve);
  check(!!was && was.ltv_pct === c.ltvPct && was.liquidation_pct === c.liquidationPct, `LTV ${c.ltvPct}% / liquidation ${c.liquidationPct}% match the evidence file`);
  check(c.status === 0, "reserve is active");
  check(c.depositRoom > 0n, `deposit room ${Number(c.depositRoom) / 1e8} ${r.collateral.symbol}`);

  // Token program and extensions of the mint: scaled UI amounts, transfer hooks and freezes change how amounts behave.
  const mint = await rpc.getAccountInfo(address(r.collateral.mint), { encoding: "jsonParsed" }).send();
  const parsed = (mint.value?.data as { parsed?: { info?: { decimals?: number; freezeAuthority?: string | null; extensions?: { extension: string; state?: Record<string, unknown> }[] } } })?.parsed?.info;
  const extensions = (parsed?.extensions ?? []).map((e) => e.extension);
  check(mint.value?.owner === c.tokenProgram, `mint owner ${mint.value?.owner} matches the reserve's token program`);
  check(parsed?.decimals === r.collateral.decimals, `mint has ${parsed?.decimals} decimals`);
  console.log(`      extensions: ${extensions.join(", ") || "none"}; freeze authority: ${parsed?.freezeAuthority ?? "none"}`);
  console.log(`      price ${Number(c.price).toFixed(2)} USD (${c.priceAgeSeconds}s old)${s.blockers.length ? `; blockers: ${s.blockers.join("; ")}` : ""}`);
  routes.push({
    routeId: r.routeId, state: r.state, symbol: r.collateral.symbol, mint: r.collateral.mint, reserve: r.collateral.reserve,
    tokenProgram: c.tokenProgram, extensions: parsed?.extensions ?? [], freezeAuthority: parsed?.freezeAuthority ?? null,
    price: c.price, priceAgeSeconds: c.priceAgeSeconds, ltvPct: c.ltvPct, liquidationPct: c.liquidationPct,
    depositCap: c.depositCap, deposited: c.deposited, blockers: s.blockers,
  });
}

const u = snaps[0]!.usdc;
console.log(`\nUSDC reserve: ${Number(u.available) / 1e6} available, ${Number(u.borrowed) / 1e6} borrowed, cap ${Number(u.borrowCap) / 1e6}, APY ${(u.borrowApy * 100).toFixed(2)}%, utilization ${(u.utilization * 100).toFixed(2)}%`);
check(!snaps[0]!.marketEmergency && !snaps[0]!.marketBorrowDisabled, "market not in emergency and borrowing not disabled");

// An empty wallet must read as "no obligation", not fail.
const empty = await reader.getPosition("11111111111111111111111111111112");
check(empty.obligation === null && !empty.hasUnsupported, "a wallet without an obligation reads as empty");

writeFileSync("evidence/kamino-routes.json", JSON.stringify({
  observedAt: new Date().toISOString(), slot, program: KLEND_PROGRAM, lendingMarket: XSTOCKS_MARKET,
  note: "Read-only SDK check. Not a borrow quote, not proof that any wallet may hold xStocks, and no transaction was simulated.",
  usdc: u, routes, failures,
}, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll checks passed. Snapshot: evidence/kamino-routes.json");
process.exit(failures.length ? 1 : 0);
