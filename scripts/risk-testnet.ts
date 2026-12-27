/**
 * Risk monitor and recovery on Stellar TESTNET through a running web app (default http://localhost:3000).
 * Safety cases, each against the real contract:
 *   1. Revoke while the app is offline: the owner revokes on chain without telling Equora. The
 *      contract refuses the agent's next payment, and the monitor marks the grant revoked.
 *   2. Interrupted signer: a claim with no hash goes back to the owner; approving pays exactly once.
 *   3. A transaction that never landed is failed only once it provably cannot land.
 *   4. A failed RPC read is stale, not "safe", and clears nothing; the next good read recovers.
 *   5. A XOXNO loan shows health and hypothetical stress; repaying and withdrawing clear it.
 *   6. The background worker runs the same checks with no model and no owner keys.
 * Owner transactions are signed here with the throwaway testnet key, standing in for the wallet.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import pg from "pg";
import { privateKeyToAccount } from "viem/accounts";
import { cctp } from "../packages/config/src/index";
import { testnetFriendbot } from "../packages/credit/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");
const APP = process.env.APP_URL ?? "http://localhost:3000";
const DB = process.env.DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora";
const n = cctp.testnet.stellar;
const server = new rpc.Server(n.rpc);
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const evm = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);
const db = new pg.Pool({ connectionString: DB, max: 2 });
const tag = Math.random().toString(36).slice(2, 6);
let cookie = "";
const log: Record<string, unknown>[] = [];
const txs: Record<string, string> = {};

async function call<T = any>(path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(APP + path, {
    method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", origin: APP, cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  return { status: res.status, data: await res.json() };
}
async function ok<T = any>(path: string, body?: unknown): Promise<T> {
  const r = await call<T>(path, body);
  if (r.status !== 200) throw new Error(`${path} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}
const expect = (cond: boolean, what: string, extra: Record<string, unknown> = {}) => {
  if (!cond) throw new Error(`FAILED: ${what} ${JSON.stringify(extra)}`);
  console.log("ok", what); log.push({ check: what, ...extra });
};
async function sign(xdr: string, label?: string) {
  const tx = TransactionBuilder.fromXDR(xdr, n.passphrase);
  tx.sign(owner);
  const sent = await server.sendTransaction(tx);
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(`${label ?? "tx"} ${r.status}`);
  if (label) txs[label] = sent.hash;
  return sent.hash;
}
async function vendor() {
  const v = Keypair.random();
  await testnetFriendbot(v.publicKey());
  const tx = new TransactionBuilder(await server.getAccount(v.publicKey()), { fee: "1000", networkPassphrase: n.passphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", n.usdcIssuer) })).setTimeout(60).build();
  tx.sign(v);
  await server.pollTransaction((await server.sendTransaction(tx)).hash, { attempts: 30 });
  return v.publicKey();
}
const check = () => ok("/api/monitor", {});
const open = (r: any) => r.findings.filter((f: any) => !f.resolvedAt);
// Async, so this process keeps serving its sockets while the worker runs.
const monitorOnce = async (env: Record<string, string> = {}) =>
  (await promisify(execFile)("pnpm", ["-s", "monitor", "--once"], { env: { ...process.env, DATABASE_URL: DB, ...env }, encoding: "utf8", timeout: 240_000 })).stdout;

const { nonce, message } = await ok("/api/auth/challenge", { base: evm.address, stellar: owner.publicKey() });
await ok("/api/auth/verify", {
  nonce, baseSignature: await evm.signMessage({ message }),
  stellarSignature: Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64"),
});

const acct = await ok("/api/credit-accounts", { action: "confirm", name: `Risk ${tag}`, hash: await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20" })).xdr) });
const base = `/api/credit-accounts/${acct.id}`;
const walletNow = async () => Number((await ok(`${base}/overview`)).walletUsdc);
while ((await walletNow()) < 4) await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "5" })).xdr);
await sign((await ok(`${base}/deposit-drafts`, { amount: "3" })).xdr);
const vendorA = await vendor();
const grant = async (label: string) => {
  const g = await ok(`${base}/grants/drafts`, { label, maxPerPayment: "2", periodCap: "5", validDays: 3, recipients: [{ address: vendorA, label: `Vendor ${tag}` }] });
  await ok(`${base}/grants/${g.grant}/confirm`, { hash: await sign(g.xdr) });
  return g.grant as string;
};

// 1. Revoke on chain while Equora is not told. The contract is the authority, then the monitor syncs.
const g1 = await grant(`Offline ${tag}`);
await sign((await ok(`${base}/grants/${g1}/revoke-drafts`, {})).xdr, "revokeOutsideApp");
const storedBefore = (await db.query("SELECT status FROM account_grants WHERE id=$1", [g1])).rows[0].status;
const denied = await ok(`${base}/payments`, { grant: g1, recipient: vendorA, amount: "1", idempotencyKey: `risk-${tag}-revoked` });
expect(storedBefore === "active" && denied.status === "refused" && denied.reason === "GRANT_REVOKED", "revoked on chain behind the app: the contract refuses the agent's payment", { reason: denied.reason });
const r1 = await check();
const storedAfter = (await db.query("SELECT status FROM account_grants WHERE id=$1", [g1])).rows[0].status;
expect(r1.recovered.some((x: any) => x.kind === "grant" && x.id === g1) && storedAfter === "revoked", "monitor marks the grant revoked so its key is never used again", { recovered: r1.recovered });

// 2. An interrupted signer: claimed, no hash, five minutes old. Nothing was sent.
const g2 = await grant(`Ops ${tag}`);
const stuck = (await db.query(
  `INSERT INTO payment_requests (account_id, grant_row, idempotency_key, requested_by, recipient, amount, status, updated_at)
   VALUES ($1,$2,$3,'agent',$4,10000000,'signing', now() - interval '5 minutes') RETURNING id`, [acct.id, g2, `risk-${tag}-stuck`, vendorA])).rows[0].id;
const r2 = await check();
const back = await ok(`${base}/payments/${stuck}`);
expect(r2.recovered.some((x: any) => x.id === stuck && x.to === "awaiting_owner") && back.status === "awaiting_owner" && back.reason === "SIGNER_INTERRUPTED",
  "interrupted signer: the claim goes back to the owner, not retried");
expect(open(r2).some((f: any) => f.code === "approval-waiting" && f.action?.target === `${acct.id}/${stuck}`), "the monitor asks the owner to approve it");
const balBefore = Number((await ok(`${base}/overview`)).chain.balance);
const paid = await ok(`${base}/payments/${stuck}/execute`, {});
const again = await ok(`${base}/payments/${stuck}/execute`, {});
const balAfter = Number((await ok(`${base}/overview`)).chain.balance);
expect(paid.status === "confirmed" && again.txHash === paid.txHash && Math.abs(balBefore - balAfter - 1) < 1e-7, "approved once, paid exactly once (a second approval returns the same receipt)", { tx: paid.txHash });
txs.recoveredPayment = paid.txHash;

// 3. A hash that never reached the network, twenty minutes old: past its 120 s validity, it cannot land.
const ghost = (await db.query(
  `INSERT INTO payment_requests (account_id, grant_row, idempotency_key, requested_by, recipient, amount, status, tx_hash, updated_at)
   VALUES ($1,$2,$3,'agent',$4,10000000,'unknown',$5, now() - interval '20 minutes') RETURNING id`, [acct.id, g2, `risk-${tag}-ghost`, vendorA, randomBytes(32).toString("hex")])).rows[0].id;
const fresh = (await db.query(
  `INSERT INTO payment_requests (account_id, grant_row, idempotency_key, requested_by, recipient, amount, status, tx_hash, updated_at)
   VALUES ($1,$2,$3,'agent',$4,10000000,'unknown',$5, now()) RETURNING id`, [acct.id, g2, `risk-${tag}-fresh`, vendorA, randomBytes(32).toString("hex")])).rows[0].id;
const r3 = await check();
const [ghostRow, freshRow] = await Promise.all([ok(`${base}/payments/${ghost}`), ok(`${base}/payments/${fresh}`)]);
expect(ghostRow.status === "failed" && ghostRow.reason === "NOT_ON_CHAIN", "a transaction that provably never landed is failed");
expect(freshRow.status === "unknown" && open(r3).some((f: any) => f.code === "payment-unsettled"), "a recent unknown stays unknown, with a warning not to pay it again");
await db.query("UPDATE payment_requests SET status='failed', reason='TEST_FIXTURE' WHERE id=$1", [fresh]);

// 4. A failed read: the worker on a dead RPC reports stale data and clears nothing.
const before4 = open(await check()).map((f: any) => f.key).sort();
const deadOut = await monitorOnce({ STELLAR_TESTNET_RPC_URL: "http://127.0.0.1:9" });
const dead = await ok("/api/monitor");
const stillOpen = open(dead).map((f: any) => f.key);
expect(/failed reads/.test(deadOut) && open(dead).some((f: any) => f.code === "read-failed") && before4.every((k: string) => stillOpen.includes(k)),
  "dead RPC: findings say the data is unreadable, and none of the earlier ones are cleared", { worker: deadOut.trim().split("\n").at(-1) });
const healed = await check();
expect(!open(healed).some((f: any) => f.code === "read-failed"), "the next good read clears the stale findings");

// 5. A small XOXNO loan: health, hypothetical stress, and the repay and withdraw actions clear it.
const q = await ok("/api/xoxno", { action: "quote", borrow: "2" });
const xlm = (Number(q.xlmNeeded) / 1e7 + 1).toFixed(7);
const sup = await ok("/api/xoxno", { action: "confirm", hash: await sign((await ok("/api/xoxno", { action: "supply", amount: xlm })).xdr, "xoxnoSupply") });
const x = sup.accounts.find((a: any) => a.debtUsdc === "0" && BigInt(a.collateralXlm) > 0n);
await ok("/api/xoxno", { action: "confirm", hash: await sign((await ok("/api/xoxno", { action: "borrow", account: x.id, amount: "2" })).xdr, "xoxnoBorrow") });
const r5 = await check();
const pos = r5.positions.find((p: any) => p.id === x.id);
expect(!!pos && pos.stress.length === 3 && open(r5).some((f: any) => f.source.kind === "xoxno" && f.code === "price-buffer"),
  "XOXNO loan: health, room for XLM to fall, and three hypothetical stress rows", { health: pos?.healthWad, ltvBps: pos?.ltvBps, stress: pos?.stress });
while ((await walletNow()) < 2.1) await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "2" })).xdr);
await ok("/api/xoxno", { action: "confirm", hash: await sign((await ok("/api/xoxno", { action: "repay", account: x.id, amount: "full" })).xdr, "xoxnoRepay") });
const idle = await check();
expect(open(idle).some((f: any) => f.source.id === x.id && f.code === "idle-collateral" && f.action?.kind === "xoxno_withdraw"), "after repaying, the monitor offers withdrawing all XLM");
await ok("/api/xoxno", { action: "confirm", hash: await sign((await ok("/api/xoxno", { action: "withdraw", account: x.id, amount: "all" })).xdr, "xoxnoWithdraw") });
const done = await check();
expect(!open(done).some((f: any) => f.source.kind === "xoxno" && f.key.split(":")[1] === x.id), "position closed: its findings are resolved");

// 6. The worker: no model, no owner keys, same rules.
const workerOut = await monitorOnce({ GROQ_API_KEY: "", SIGNER_ENCRYPTION_KEY: "" });
const status = await ok("/api/monitor");
expect(!!status.lastWorkerRun && Date.now() - Date.parse(status.lastWorkerRun.at) < 300_000, "background worker ran without the model key or signer key", { worker: workerOut.trim().split("\n").at(-1) });

// Clean up.
const rv = await ok(`${base}/grants/${g2}/revoke-drafts`, {});
await ok(`${base}/grants/${g2}/revoke-confirm`, { hash: await sign(rv.xdr) });
const left = (await ok(`${base}/overview`)).chain.balance;
if (Number(left) > 0) await sign((await ok(`${base}/withdraw-drafts`, { amount: left })).xdr);
await db.end();

writeFileSync("evidence/testnet-risk.json", JSON.stringify({
  network: "stellar testnet", ranAt: new Date().toISOString(), creditAccount: acct.contract, xoxnoAccount: x.id,
  note: "Rule-based monitor; no model involved. Fixture rows for cases 2 and 3 were inserted into the app database to simulate a crashed signer and a transaction that never reached the network; every on-chain effect is a real testnet transaction.",
  transactions: txs, steps: log,
}, null, 2) + "\n");
console.log("\nrisk checks passed");
