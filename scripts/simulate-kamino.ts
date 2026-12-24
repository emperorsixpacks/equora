/**
 * Builds and simulates the four standard Kamino actions for REAL mainnet owners, without any signature
 * (plan V2 §12: "actual eligible mainnet wallet simulation before any live action"). Nothing is sent.
 *
 * Fixtures are found fresh on each run: standard (Vanilla) xStocks obligations with SPYx supplied and USDC
 * borrowed. They are public accounts used only as simulation subjects; no fixture is stored in the repo.
 * Writes evidence/kamino-simulations.json with the program list, steps and compute use, not the owners.
 */
import { writeFileSync } from "node:fs";
import { address, createSolanaRpc } from "@solana/kit";
import { getAddressDecoder } from "@solana/kit";
import { Obligation } from "@kamino-finance/klend-sdk";
const encodeBase58 = (bytes: Uint8Array) => getAddressDecoder().decode(bytes) as string;
import { KLEND_PROGRAM, kaminoRoutes, SOLANA_USDC, XSTOCKS_MARKET } from "../packages/config/src/markets";
import { createKaminoReader } from "../packages/lending/src/kamino";
import { createKaminoTxBuilder, XSTOCKS_LOOKUP_TABLE, type KaminoActionKind } from "../packages/lending/src/kamino-tx";

const rpc = createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Public RPC answers 429 under load: back off and retry rather than report a false failure. */
async function retry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) { if (i >= tries || !/429|Too Many/.test((e as Error).message)) throw e; await pause(2000 * (i + 1)); }
  }
}
/** Step labels name accounts; keep the instruction names only, so no owner can be traced from the evidence. */
const label = (s: string) => s.replace(/\[[^\]]*\]/g, "").replace(/\((reserve|obligation)=[^)]*\)/g, "");
const route = kaminoRoutes.find((r) => r.collateral.symbol === "SPYx")!;
const NULL = "11111111111111111111111111111111";
const failures: string[] = [];
const check = (ok: boolean, label: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failures.push(label); };

const lut = await rpc.getAccountInfo(address(XSTOCKS_LOOKUP_TABLE), { encoding: "base64" }).send();
check(lut.value?.owner === "AddressLookupTab1e1111111111111111111111111", "xStocks lookup table is an address lookup table account");

const reader = createKaminoReader({ rpc, routes: kaminoRoutes, cacheSeconds: 600 });
const builder = createKaminoTxBuilder({ rpc, loadMarket: reader.market });

// Find candidate owners: Vanilla obligations holding only SPYx and owing only USDC.
const keys = (await rpc.getProgramAccounts(address(KLEND_PROGRAM), {
  encoding: "base64", dataSlice: { offset: 0, length: 0 },
  filters: [{ dataSize: 3344n }, { memcmp: { offset: 32n, bytes: XSTOCKS_MARKET as never, encoding: "base58" } }],
}).send()).map((o) => o.pubkey);
const owners: string[] = [];
for (let i = 0; i < keys.length && owners.length < 12 && i < 3000; i += 100) {
  const batch = await rpc.getMultipleAccounts(keys.slice(i, i + 100), { encoding: "base64" }).send();
  for (const acc of batch.value) {
    if (!acc) continue;
    const o = Obligation.decode(Buffer.from((acc.data as [string, string])[0], "base64"));
    if (o.tag.toString() !== "0") continue;
    const dep = o.deposits.filter((d) => d.depositReserve !== NULL && d.depositedAmount.gtn(0));
    const bor = o.borrows.filter((b) => b.borrowReserve !== NULL && !b.borrowedAmountSf.isZero());
    if (dep.length === 1 && dep[0]!.depositReserve === route.collateral.reserve && bor.length === 1 && bor[0]!.borrowReserve === route.usdcReserve) owners.push(o.owner);
  }
  await pause(300);
}
console.log(`\n${owners.length} candidate owners with a Vanilla SPYx/USDC obligation`);

async function balance(owner: string, mint: string) {
  const r = await retry(() => rpc.getTokenAccountsByOwner(address(owner), { mint: address(mint) }, { encoding: "jsonParsed" }).send());
  return r.value.reduce((s, a) => s + BigInt((a.account.data as { parsed: { info: { tokenAmount: { amount: string } } } }).parsed.info.tokenAmount.amount), 0n);
}

// One success per action is enough; small amounts keep each inside the owner's balance and limits.
const plan: { action: KaminoActionKind; amount: bigint | "all"; needs?: () => (o: string) => Promise<boolean> }[] = [
  { action: "borrow", amount: 100_000n },                                                       // 0.10 USDC
  { action: "repay", amount: 100_000n, needs: () => async (o) => (await balance(o, SOLANA_USDC)) >= 100_000n },
  { action: "withdraw", amount: 10_000n },                                                      // 0.0001 SPYx
  { action: "deposit", amount: 10_000n, needs: () => async (o) => (await balance(o, route.collateral.mint)) >= 10_000n },
];
// Deposit also needs wallets that hold SPYx: add holders found by mint (Token-2022 accounts, owner at byte 32,
// amount at byte 64). Some will have no obligation yet, which exercises first-time setup.
const holders = await retry(() => rpc.getProgramAccounts(address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"), {
  encoding: "base64", dataSlice: { offset: 32, length: 40 },
  filters: [{ memcmp: { offset: 0n, bytes: route.collateral.mint as never, encoding: "base58" } }],
}).send()).catch(() => []);
const depositOwners = holders
  .map((h) => { const b = Buffer.from((h.account.data as [string, string])[0], "base64"); return { owner: encodeBase58(b.subarray(0, 32)), amount: b.readBigUInt64LE(32) }; })
  .filter((h) => h.amount >= 10_000n && h.amount < 10n ** 12n)
  .slice(0, 15).map((h) => h.owner as string);
console.log(`${depositOwners.length} SPYx holders to try for deposit`);
const results: Record<string, unknown>[] = [];
for (const step of plan) {
  let done = false;
  const errors: string[] = [];
  for (const owner of step.action === "deposit" ? [...owners, ...depositOwners] : owners) {
    try {
      if (step.needs && !(await step.needs()(owner))) { errors.push("owner lacks the balance"); continue; }
      const tx = await retry(() => builder.build(route, owner, step.action, step.amount));
      check(true, `${step.action}: built and simulated (${tx.simulation.unitsConsumed} compute units)`);
      console.log(`      programs: ${tx.programs.join(", ")}\n      steps: ${tx.steps.map(label).join(" -> ")}`);
      results.push({ action: step.action, amount: tx.amount, programs: tx.programs, steps: tx.steps.map(label), unitsConsumed: tx.simulation.unitsConsumed, bytes: Buffer.from(tx.transaction, "base64").length });
      done = true;
      break;
    } catch (e) { errors.push((e as Error).message.slice(0, 160)); }
    await pause(400);
  }
  if (!done) check(false, `${step.action}: no candidate simulated cleanly (${[...new Set(errors)].slice(0, 3).join(" / ")})`);
}

writeFileSync("evidence/kamino-simulations.json", JSON.stringify({
  observedAt: new Date().toISOString(), routeId: route.routeId, lookupTable: XSTOCKS_LOOKUP_TABLE,
  note: "Unsigned transactions simulated with sigVerify off against real owners' Vanilla obligations. Nothing was signed or sent; owners are not recorded.",
  results, failures,
}, null, 2) + "\n");
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll four actions simulated. Evidence: evidence/kamino-simulations.json");
process.exit(failures.length ? 1 : 0);
