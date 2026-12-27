/**
 * The contract-event index and cross-plan holds on Stellar TESTNET, through a running web app
 * (default http://localhost:3000) and the same Postgres it uses (DATABASE_URL).
 *
 * A fresh treasury holds 4 USDC with no floor. Two owner-only intents of 3 USDC each are opened.
 * The owner approves a plan for intent A that reserves 3 of treasury cash. A plan for intent B then
 * sees only 1 USDC of treasury cash: the other 3 are held for A's approved plan. The owner then
 * reserves A's 3 with a transaction signed outside the app (the app is never told). One pass of the
 * event index records it as a receipt under A's plan and wakes nothing twice; a fresh plan for B
 * shows the same 1 USDC, now because the chain holds it, not because of a hold. It also reports
 * the owner's Base and Solana wallet USDC as bridge routes. Both intents are cancelled at the end
 * and the cash withdrawn. Owner steps are signed by the throwaway key in .env.testnet.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { cctp } from "../packages/config/src/index";
import { testnetFriendbot } from "../packages/credit/src/index";
import { createIndexer } from "../packages/credit/src/indexer";
import { creditServiceFromEnv } from "../packages/credit/src/setup";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");
const APP = process.env.APP_URL ?? "http://localhost:3000";
const n = cctp.testnet.stellar;
const server = new rpc.Server(n.rpc);
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const evm = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);
let cookie = "";
const log: Record<string, unknown>[] = [];

async function call<T = any>(path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(APP + path, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", origin: APP, cookie }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  return { status: res.status, data: await res.json() };
}
const ok = async <T = any>(path: string, body?: unknown) => {
  const r = await call<T>(path, body);
  if (r.status !== 200) throw new Error(`${path} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};
const expect = (cond: boolean, what: string) => { if (!cond) throw new Error(`FAILED: ${what}`); log.push({ step: "check", check: what }); console.log("ok", what); };
const note = (step: string, d: Record<string, unknown> = {}) => { log.push({ step, ...d }); console.log(step, JSON.stringify(d)); };
async function sign(xdr: string) {
  const tx = TransactionBuilder.fromXDR(xdr, n.passphrase);
  tx.sign(owner);
  const sent = await server.sendTransaction(tx);
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(r.status);
  return sent.hash;
}
const signText = (m: string) => Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${m}`).digest())).toString("base64");

const svc = await creditServiceFromEnv({ ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora" });
const indexer = createIndexer(svc);
// Start the index at the chain head, so this run's events are the only new ones it reads.
await indexer.pass();

const { nonce, message } = await ok<{ nonce: string; message: string }>("/api/auth/challenge", { base: evm.address, stellar: owner.publicKey() });
await ok("/api/auth/verify", { nonce, baseSignature: await evm.signMessage({ message }), stellarSignature: signText(message) });
expect(cookie.length > 0, "owner signed in");

await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "5" })).xdr);
const created = await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20", floor: "0", periodDays: 30 })).xdr);
const acct = await ok("/api/credit-accounts", { action: "confirm", hash: created, name: "Index and holds" });
const base = `/api/credit-accounts/${acct.id}`;
await sign((await ok(`${base}/deposit-drafts`, { amount: "4" })).xdr);
const v = Keypair.random();
await testnetFriendbot(v.publicKey());
const tl = new TransactionBuilder(await server.getAccount(v.publicKey()), { fee: "1000", networkPassphrase: n.passphrase }).addOperation(Operation.changeTrust({ asset: new Asset("USDC", n.usdcIssuer) })).setTimeout(60).build();
tl.sign(v);
await server.pollTransaction((await server.sendTransaction(tl)).hash, { attempts: 30 });
note("treasury ready", { contract: acct.contract, cash: "4", floor: "0" });

const openIntent = async (tag: string) => {
  const d = await ok(`${base}/intents/drafts`, { grant: null, recipient: v.publicKey(), amount: "3", purpose: `invoice ${tag}`, ttlMinutes: 120, idempotencyKey: `holds-${tag}-${randomBytes(4).toString("hex")}` });
  const r = await ok(`${base}/intents/${d.intent.id}/receipts`, { hash: await sign(d.xdr) });
  expect(r.chain.phase === "OPEN", `intent ${tag} open for 3 USDC`);
  return r;
};
const A = await openIntent("A"), B = await openIntent("B");

// A's plan takes 3 of the 4 USDC; the owner approves it.
const pa = await ok(`${base}/intents/${A.id}/funding-plans`, { useWallet: false });
expect(pa.recommended === "own-funds" && pa.options[0].legs[0].kind === "reserve_cash" && pa.options[0].legs[0].usdc === "3", "A's plan reserves 3 of treasury cash");
await ok(`${base}/intents/${A.id}/funding-plans/${pa.id}/approve`, { hash: pa.hash, option: "own-funds" });

// B now sees only 1: 3 are held for A.
const pb = await ok(`${base}/intents/${B.id}/funding-plans`, { useWallet: false });
const ownB = pb.options.find((o: any) => o.id === "own-funds");
expect(pb.observed.heldForOtherPlans.treasury === "30000000", "B's plan holds back the 3 USDC promised to A");
expect(ownB?.legs[0].usdc === "1" && ownB.usdcUncovered === "2", "B's plan counts only the 1 USDC left, and says 2 are missing");
const bridges = [...pb.options, ...pb.excluded].filter((o: any) => /^(bridge:)?(base|solana)-wallet$/.test(o.id ?? o.routeId)).map((o: any) => ({ route: o.id ?? o.routeId, usable: !!o.id, why: o.reasons }));
note("plans quoted", { aPlan: pa.revision, bHeld: pb.observed.heldForOtherPlans, bNote: pb.note, bridgeRoutes: bridges });

// The owner reserves A's 3 outside the app: the transaction is signed and sent, the app is not told.
const outside = await sign((await ok(`${base}/intents/${A.id}/reserve-drafts`, { amount: "3" })).xdr);
let a = await ok(`${base}/intents/${A.id}`);
expect(!a.receipts.some((r: any) => r.kind === "reserve"), "the app has no receipt for the outside reservation yet");
expect(a.chain.reserved === "3", "but the chain already shows 3 reserved");
const pass = await indexer.pass();
a = await ok(`${base}/intents/${A.id}`);
const rec = a.receipts.find((r: any) => r.kind === "reserve");
expect(!!rec && rec.txHash === outside && rec.by === "chain", "one index pass recorded it as a receipt from the chain");
expect((await indexer.pass()).events === 0, "a second pass records nothing new");
note("event index", { pass, receipt: rec });

const pb2 = await ok(`${base}/intents/${B.id}/funding-plans`, { useWallet: false });
expect(pb2.observed.heldForOtherPlans.treasury === "0", "the hold is gone once A's cash is reserved on chain");
expect(pb2.options.find((o: any) => o.id === "own-funds")?.legs[0].usdc === "1", "B still sees exactly 1 USDC: counted once, not twice");

for (const i of [A, B]) await ok(`${base}/intents/${i.id}/receipts`, { hash: await sign((await ok(`${base}/intents/${i.id}/cancel-drafts`, {})).xdr) });
await indexer.pass();
note("both intents cancelled; treasury withdrawn", { tx: await sign((await ok(`${base}/withdraw-drafts`, { amount: "4" })).xdr) });

writeFileSync("evidence/testnet-index-holds.json", JSON.stringify({
  observedAt: new Date().toISOString(), network: "stellar-testnet", app: "local dev server and its Postgres", contract: acct.contract, outsideReserveTx: outside,
  note: "Owner steps signed by the throwaway owner key. The outside reservation was submitted straight to Stellar; only the event index told the app.",
  steps: log,
}, null, 2) + "\n");
await svc.store.close();
console.log("\nEvent index and holds verified. Evidence: evidence/testnet-index-holds.json");
process.exit(0);
