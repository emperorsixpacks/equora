/**
 * Drives the liquidity-intent HTTP API of a running web app (default http://localhost:3000) on Stellar
 * TESTNET, the way the Accounts page does: sign in with both wallets, open a 5 USDC intent, quote a
 * funding plan with every live route the app reads (XOXNO, Base Morpho, Solana Kamino, the wallet),
 * approve it, reserve 2 of cash, deposit 3, settle with the grant's key, and check a replay and a
 * cancel. The throwaway keys in .env.testnet stand in for the wallets; no loan is taken.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { cctp } from "../packages/config/src/index";
import { testnetFriendbot } from "../packages/credit/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");
const APP = process.env.APP_URL ?? "http://localhost:3000";
const n = cctp.testnet.stellar;
const server = new rpc.Server(n.rpc);
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const evm = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);
let cookie = "";

async function call<T = any>(path: string, body?: unknown, o: { origin?: string; auth?: boolean } = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(APP + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: o.origin ?? APP, ...(o.auth === false ? {} : { cookie }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  return { status: res.status, data: await res.json() };
}
const ok = async <T = any>(path: string, body?: unknown) => {
  const r = await call<T>(path, body);
  if (r.status !== 200) throw new Error(`${path} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};
const expect = (cond: boolean, what: string) => { if (!cond) throw new Error(`FAILED: ${what}`); console.log("ok", what); };
async function sign(xdr: string) {
  const tx = TransactionBuilder.fromXDR(xdr, n.passphrase);
  tx.sign(owner);
  const sent = await server.sendTransaction(tx);
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(r.status);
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

expect((await call("/api/credit-accounts", undefined, { auth: false })).status === 401, "unauthenticated read refused");

const { nonce, message } = await ok<{ nonce: string; message: string }>("/api/auth/challenge", { base: evm.address, stellar: owner.publicKey() });
await ok("/api/auth/verify", {
  nonce, baseSignature: await evm.signMessage({ message }),
  stellarSignature: Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64"),
});
expect(cookie.length > 0, "signed in with both wallets");
expect((await call("/api/credit-accounts", { action: "draft" }, { origin: "https://evil.example" })).status === 400, "cross-origin write refused");

const log: Record<string, unknown>[] = [];
const note = (step: string, d: Record<string, unknown> = {}) => { log.push({ step, ...d }); console.log(step, JSON.stringify(d)); };

const hash = await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20", floor: "0.5", periodDays: 30 })).xdr);
const acct = await ok("/api/credit-accounts", { action: "confirm", hash, name: "Intent API test" });
expect(!!acct.id, `treasury ${acct.contract} confirmed`);
const base = `/api/credit-accounts/${acct.id}`;
await sign((await ok(`${base}/deposit-drafts`, { amount: "2.5" })).xdr);

const vendorA = await vendor();
const g = await ok(`${base}/grants/drafts`, { label: "Vendor payments", maxPerPayment: "5", periodCap: "10", periodDays: 30, validDays: 3, recipients: [{ address: vendorA, label: "Hosting vendor" }] });
await ok(`${base}/grants/${g.grant}/confirm`, { hash: await sign(g.xdr) });

const key = `api-intent-${randomBytes(6).toString("hex")}`;
const d = await ok(`${base}/intents/drafts`, { grant: g.grant, recipient: vendorA, amount: "5", purpose: "invoice INV-2048", ttlMinutes: 60, idempotencyKey: key });
const i = d.intent.id;
let v = await ok(`${base}/intents/${i}/receipts`, { hash: await sign(d.xdr) });
expect(v.chain.phase === "OPEN", "intent opened through the API");
note("opened", { tx: v.openTx, intentId: v.intentId });
expect((await call(`${base}/intents/drafts`, { grant: g.grant, recipient: vendorA, amount: "4", idempotencyKey: key })).status === 422, "same key, other terms: refused");
expect((await call(`${base}/intents/${i}/settle`, {})).data.code === "NOT_FULLY_FUNDED", "settle before funding refused");

const plan = await ok(`${base}/intents/${i}/funding-plans`, {});
note("plan", {
  revision: plan.revision, hash: plan.hash, recommended: plan.recommended,
  options: plan.options.map((o: any) => ({ id: o.id, legs: o.legs.map((l: any) => `${l.kind} ${l.usdc}`), newDebt: o.usdcNewDebt })),
  excluded: plan.excluded.map((e: any) => ({ route: e.routeId, why: e.reasons })),
});
expect(plan.recommended === "own-funds", "plan prefers owned cash over any loan");
expect((await call(`${base}/intents/${i}/funding-plans/${plan.id}/approve`, { hash: plan.hash.replace(/./, "0"), option: "own-funds" })).data.code === "PLAN_CHANGED", "approval with a different hash refused");
await ok(`${base}/intents/${i}/funding-plans/${plan.id}/approve`, { hash: plan.hash, option: "own-funds" });

const r = await ok(`${base}/intents/${i}/reserve-drafts`, { amount: "2" });
v = await ok(`${base}/intents/${i}/receipts`, { hash: await sign(r.xdr), plan: plan.id });
expect(v.chain.phase === "PARTIALLY_FUNDED" && v.chain.reserved === "2", "2 reserved: partly funded");
const dep = await ok(`${base}/intents/${i}/deposit-drafts`, {});
v = await ok(`${base}/intents/${i}/receipts`, { hash: await sign(dep.xdr), plan: plan.id });
expect(v.chain.phase === "FUNDED" && v.plan.status === "completed", "3 deposited: funded, plan completed");
note("funded", { reserve: v.receipts[1].txHash, deposit: v.receipts[2].txHash });

v = await ok(`${base}/intents/${i}/settle`, {});
expect(v.status === "settled" && v.chain.state === "Settled", "settled by the grant's key");
note("settled", { tx: v.settleTx });
const again = await ok(`${base}/intents/${i}/settle`, {});
expect(again.settleTx === v.settleTx, "second settle returns the one settlement");
expect((await call(`${base}/intents/${i}/receipts`, { hash: v.openTx.replace(/./, "f") })).status === 422, "an unknown hash is not accepted as a receipt");

const d2 = await ok(`${base}/intents/drafts`, { recipient: vendorA, amount: "0.5", ttlMinutes: 30, idempotencyKey: `api-own-${randomBytes(6).toString("hex")}` });
await ok(`${base}/intents/${d2.intent.id}/receipts`, { hash: await sign(d2.xdr) });
const c = await ok(`${base}/intents/${d2.intent.id}/cancel-drafts`, {});
const closed = await ok(`${base}/intents/${d2.intent.id}/receipts`, { hash: await sign(c.xdr) });
expect(closed.status === "canceled", "owner-only intent cancelled");
const list = await ok(`${base}/intents`);
expect(list.intents.length === 2, "both intents listed");
await sign((await ok(`${base}/withdraw-drafts`, { amount: "0.5" })).xdr);

writeFileSync("evidence/testnet-intent-api.json", JSON.stringify({ observedAt: new Date().toISOString(), network: "stellar-testnet", app: "local dev server", contract: acct.contract, steps: log }, null, 2) + "\n");
console.log("\nIntent API verified. Evidence: evidence/testnet-intent-api.json");
