/**
 * Stale prices and full worker coverage on Stellar TESTNET.
 *
 * XOXNO's price feed cannot be made stale on demand, so this puts a fault-injecting RPC proxy in
 * front of the real testnet RPC. It forwards every request unchanged, except that the result of
 * XOXNO's `get_market_indexes_detailed` comes back with `stale: true`. Everything else (positions,
 * health, simulations of repay and withdraw) is real chain state, and every transaction is real.
 *
 *   1. Sign-in records the proven Stellar + Base pair; the background worker then reads that owner's
 *      Base Morpho loan and CCTP transfers as well as Stellar.
 *   2. With a real XOXNO loan open and the price reported stale: the quote is blocked, borrowing
 *      and supplying are refused, and the worker records a stale-price finding.
 *   3. Under the same stale price, repaying in full and withdrawing all XLM still work.
 *   4. Once prices read fresh again, the stale finding is resolved.
 * The app's XOXNO code is used directly (packages/lending/src/xoxno.ts); the owner's throwaway
 * testnet key signs, standing in for the wallet.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { Keypair, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import pg from "pg";
import { privateKeyToAccount } from "viem/accounts";
import { cctp } from "../packages/config/src/index";
import { XoxnoError, createXoxno } from "../packages/lending/src/xoxno";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");
const APP = process.env.APP_URL ?? "http://localhost:3000";
const DB = process.env.DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora";
const n = cctp.testnet.stellar;
const server = new rpc.Server(n.rpc);
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const evm = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);
const db = new pg.Pool({ connectionString: DB, max: 2 });
const log: Record<string, unknown>[] = [];
const txs: Record<string, string> = {};
const expect = (cond: boolean, what: string, extra: Record<string, unknown> = {}) => {
  if (!cond) throw new Error(`FAILED: ${what} ${JSON.stringify(extra)}`);
  console.log("ok", what); log.push({ check: what, ...extra });
};

// ----- The fault-injecting proxy -----
const text = (s: any) => (s?.bytes ? Buffer.from(s.bytes).toString() : String(s));
let injected = 0;
const proxy = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks).toString();
  const upstream = await fetch(n.rpc, { method: "POST", headers: { "content-type": "application/json" }, body });
  let out = await upstream.text();
  try {
    const call = JSON.parse(body);
    if (call.method === "simulateTransaction") {
      const op: any = TransactionBuilder.fromXDR(call.params.transaction, n.passphrase).operations[0];
      if (op?.type === "invokeHostFunction" && text(op.func?.invokeContract?.functionName) === "get_market_indexes_detailed") {
        const json = JSON.parse(out);
        const r = json.result?.results?.[0];
        if (r?.xdr) {
          const v: any = xdr.ScVal.fromXDR(r.xdr, "base64");
          for (const m of v.vec ?? []) for (const e of m.map ?? []) if (text(e.key.sym) === "stale") e.val = xdr.ScVal.scvBool(true);
          r.xdr = v.toXDR("base64");
          out = JSON.stringify(json);
          injected++;
        }
      }
    }
  } catch { /* forward unchanged */ }
  res.writeHead(upstream.status, { "content-type": "application/json" }).end(out);
});
await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
const PROXY = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;

const policy = { appLtvBps: 3500n, pilotCap: null };
const live = createXoxno({ network: "testnet", rpcUrl: n.rpc, usdcIssuer: n.usdcIssuer, policy });
const stale = createXoxno({ network: "testnet", rpcUrl: PROXY, usdcIssuer: n.usdcIssuer, policy });
async function sign(xdrText: string, label: string) {
  const tx = TransactionBuilder.fromXDR(xdrText, n.passphrase);
  tx.sign(owner);
  const sent = await server.sendTransaction(tx);
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(`${label} ${r.status}`);
  txs[label] = sent.hash;
  return sent.hash;
}
const monitorOnce = async (env: Record<string, string> = {}) =>
  (await promisify(execFile)("pnpm", ["-s", "monitor", "--once"], { env: { ...process.env, DATABASE_URL: DB, ...env }, encoding: "utf8", timeout: 300_000 })).stdout.trim();
const refused = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e) { return e instanceof XoxnoError ? e.code : `other: ${(e as Error).message}`; } };
const findings = async () => (await db.query("SELECT key, code, severity, resolved_at FROM risk_findings WHERE env='testnet' AND owner=$1", [owner.publicKey()])).rows;
const me = owner.publicKey();

// 1. Sign-in proves the pair; the worker then watches the Base loan and transfers too.
await monitorOnce(); // make sure the schema (owner_links) exists before signing in
let cookie = "";
const post = async (path: string, body: unknown) => {
  const res = await fetch(APP + path, { method: "POST", headers: { "content-type": "application/json", origin: APP, cookie }, body: JSON.stringify(body) });
  const set = res.headers.get("set-cookie"); if (set) cookie = set.split(";")[0]!;
  const data = await res.json(); if (res.status !== 200) throw new Error(`${path} ${res.status} ${JSON.stringify(data)}`); return data;
};
const { nonce, message } = await post("/api/auth/challenge", { base: evm.address, stellar: me });
await post("/api/auth/verify", { nonce, baseSignature: await evm.signMessage({ message }), stellarSignature: Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64") });
const link = (await db.query("SELECT base FROM owner_links WHERE env='testnet' AND stellar=$1", [me])).rows;
expect(link.some((r) => r.base.toLowerCase() === evm.address.toLowerCase()), "sign-in recorded the Stellar + Base pair both wallets signed");
await monitorOnce();
const run1 = (await db.query("SELECT sources FROM monitor_runs WHERE env='testnet' AND owner=$1 AND by='worker' ORDER BY at DESC LIMIT 1", [me])).rows[0];
const kinds = new Set((run1.sources as { kind: string; ok: boolean }[]).filter((s) => s.ok).map((s) => s.kind));
expect(kinds.has("morpho") && kinds.has("bridge") && kinds.has("xoxno") && kinds.has("credit"), "the background worker read the Base loan and CCTP transfers as well as Stellar",
  { sources: (run1.sources as { kind: string; ok: boolean; label: string }[]).map((s) => `${s.kind}:${s.ok ? "ok" : "unread"}`) });

// 2. A real loan, then a stale price.
const q = await live.quote(me, { borrowUsdc: 10_000_000n });
const supply = q.xlmNeeded + 10_000_000n;
await sign(await live.supplyTx(me, supply), "supply");
const acct = (await live.accounts(me)).find((a) => a.debtUsdc === 0n && a.collateralXlm > 0n)!;
await sign((await live.borrowTx(me, acct.id, 10_000_000n)).xdr, "borrow");
const m = await stale.market();
expect(injected > 0 && m.blockers.some((b) => /stale/i.test(b)), "with the price reported stale, the market shows a stale-price blocker", { blockers: m.blockers });
const sq = await stale.quote(me, { borrowUsdc: 10_000_000n, accountId: acct.id });
expect(sq.blockers.some((b) => /stale/i.test(b)), "a quote for more debt is blocked by the stale price");
expect((await refused(() => stale.borrowTx(me, acct.id, 10_000_000n))) === "QUOTE_BLOCKED", "borrowing more is refused");
expect((await refused(() => stale.supplyTx(me, 10_000_000n, acct.id))) === "MARKET_BLOCKED", "supplying more collateral is refused too (no new risk on unknown prices)");
const workerStale = await monitorOnce({ STELLAR_TESTNET_RPC_URL: PROXY });
const f2 = await findings();
expect(f2.some((f) => f.key === `xoxno:${acct.id}:stale` && !f.resolved_at), "the worker records a stale-price finding on the open position", { worker: workerStale.split("\n").at(-1) });

// 3. Recovery under the same stale price: repay in full, then withdraw everything.
await sign(await stale.repayTx(me, acct.id, "full"), "repayWhileStale");
expect((await live.accounts(me)).find((a) => a.id === acct.id)?.debtUsdc === 0n, "repaying in full works while the price is stale; debt is zero on chain");
await sign(await stale.withdrawTx(me, acct.id, "all"), "withdrawWhileStale");
expect(!(await live.accounts(me)).some((a) => a.id === acct.id && a.collateralXlm > 0n), "withdrawing all XLM works while the price is stale");

// 4. Fresh prices again: the stale finding resolves.
await monitorOnce();
const f4 = await findings();
expect(f4.filter((f) => f.key.startsWith(`xoxno:${acct.id}:`)).every((f) => f.resolved_at), "with fresh prices the position's findings, stale included, are resolved");

proxy.close();
await db.end();
writeFileSync("evidence/testnet-stale.json", JSON.stringify({
  network: "stellar testnet", ranAt: new Date().toISOString(), xoxnoAccount: acct.id,
  note: "XOXNO's price cannot be made stale on demand, so a local RPC proxy marked only get_market_indexes_detailed results stale. All positions, simulations and transactions are real testnet state.",
  injectedStaleReads: injected, transactions: txs, steps: log,
}, null, 2) + "\n");
console.log("\nstale-price and worker-coverage checks passed");
