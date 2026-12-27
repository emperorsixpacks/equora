/**
 * Variable bills and a bridge leg inside an intent, on Stellar TESTNET and Base Sepolia, through the
 * HTTP API of a running web app (default http://localhost:3000) and its scheduler endpoint as the
 * agent's clock. The bridge worker (`pnpm worker`) must run against the same Postgres.
 *
 * Bridge leg: the owner opens a 2 USDC intent and asks for a plan that leaves treasury and Stellar
 * wallet cash aside. The plan offers the owner's own Base Sepolia USDC, bridged with Circle CCTP. The
 * owner approves it, burns on Base (their EVM key signs), and the transfer is tied to the plan. Once
 * Circle attests, the owner receives it on Stellar, which becomes one `bridge` receipt under the plan;
 * the owner deposits it and settles: the vendor receives exactly 2 USDC.
 *
 * Variable bill (while the bridge is in transit): the owner signs a bill of "up to 5 USDC" and starts
 * the agent. The agent opens nothing and raises one "set the amount" alert. A wrong amount and a
 * signature over another amount are refused; the owner signs 2 USDC, and the clock alone opens,
 * reserves and settles exactly 2. Once open, the amount can no longer change.
 *
 * Every owner step is signed by the throwaway keys in .env.testnet, standing in for the wallets.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { createPublicClient, createWalletClient, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cctp } from "../packages/config/src/index";
import { testnetFriendbot } from "../packages/credit/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");
const tickSecret = readFileSync("apps/web/.env.local", "utf8").match(/^AGENT_TICK_SECRET=(.+)$/m)?.[1]?.trim();
if (!tickSecret) throw new Error("Set AGENT_TICK_SECRET in apps/web/.env.local and restart the web app.");
const APP = process.env.APP_URL ?? "http://localhost:3000";
const n = cctp.testnet.stellar;
const server = new rpc.Server(n.rpc);
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const evm = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);
const baseRpc = http(process.env.BASE_SEPOLIA_RPC_URL);
const baseWallet = createWalletClient({ account: evm, chain: baseSepolia, transport: baseRpc });
const basePublic = createPublicClient({ chain: baseSepolia, transport: baseRpc });
let cookie = "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log: Record<string, unknown>[] = [];

async function call<T = any>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(APP + path, {
    method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", origin: APP, cookie, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90_000),
  });
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  return { status: res.status, data: await res.json() };
}
const ok = async <T = any>(path: string, body?: unknown) => {
  let r = await call<T>(path, body);
  // Stellar RPC sheds load with 502 "preflight queue full"; a draft is read-only, so asking again is safe.
  for (let t = 0; r.status === 502 && t < 5; t++) { await sleep(10_000); r = await call<T>(path, body); }
  if (r.status !== 200) throw new Error(`${path} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};
const expect = (cond: boolean, what: string) => { if (!cond) throw new Error(`FAILED: ${what}`); log.push({ step: "check", check: what }); console.log("ok", what); };
const note = (step: string, d: Record<string, unknown> = {}) => { log.push({ step, at: new Date().toISOString(), ...d }); console.log(step, JSON.stringify(d)); };
async function sign(xdr: string) {
  const tx = TransactionBuilder.fromXDR(xdr, n.passphrase);
  tx.sign(owner);
  const sent = await server.sendTransaction(tx);
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(r.status);
  return sent.hash;
}
const signText = (message: string) => Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64");
const tick = async () => {
  const r = await call<{ ran: number; outcomes: string[] }>("/api/agent/tick", {}, { authorization: `Bearer ${tickSecret}`, cookie: "" });
  if (r.status !== 200) throw new Error(`tick → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};
const usdcOf = async (who: string) => {
  const a = await (await fetch(`https://horizon-testnet.stellar.org/accounts/${who}`)).json();
  return String(a.balances.find((x: any) => x.asset_code === "USDC" && x.asset_issuer === n.usdcIssuer)?.balance ?? "0");
};
const diff = (a: string, b: string) => Number((Number(b) - Number(a)).toFixed(7));

// ----- Setup: a treasury with 5 USDC, no floor, a vendor, and an agent grant -----
const { nonce, message } = await ok<{ nonce: string; message: string }>("/api/auth/challenge", { base: evm.address, stellar: owner.publicKey() });
await ok("/api/auth/verify", { nonce, baseSignature: await evm.signMessage({ message }), stellarSignature: signText(message) });
expect(cookie.length > 0, "owner signed in with both wallets");
await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "5" })).xdr);
const created = await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20", floor: "0", periodDays: 30 })).xdr);
const acct = await ok("/api/credit-accounts", { action: "confirm", hash: created, name: "Bills and bridge" });
const base = `/api/credit-accounts/${acct.id}`;
await sign((await ok(`${base}/deposit-drafts`, { amount: "5" })).xdr);
const v0 = Keypair.random();
await testnetFriendbot(v0.publicKey());
const tl = new TransactionBuilder(await server.getAccount(v0.publicKey()), { fee: "1000", networkPassphrase: n.passphrase })
  .addOperation(Operation.changeTrust({ asset: new Asset("USDC", n.usdcIssuer) })).setTimeout(60).build();
tl.sign(v0);
await server.pollTransaction((await server.sendTransaction(tl)).hash, { attempts: 30 });
const vendor = v0.publicKey();
const g = await ok(`${base}/grants/drafts`, { label: "Treasury agent", maxPerPayment: "5", periodCap: "10", periodDays: 30, validDays: 3, recipients: [{ address: vendor, label: "Utilities vendor" }], actions: ["open", "reserve", "settle"] });
await ok(`${base}/grants/${g.grant}/confirm`, { hash: await sign(g.xdr) });
note("treasury ready", { contract: acct.contract, cash: "5", floor: "0" });

// ----- Bridge leg, part 1: plan, approve, burn on Base, tie the transfer to the plan -----
const d = await ok(`${base}/intents/drafts`, { grant: null, recipient: vendor, amount: "2", purpose: "bridged invoice", ttlMinutes: 24 * 60, idempotencyKey: `bridge-${randomBytes(4).toString("hex")}` });
const bi = await ok(`${base}/intents/${d.intent.id}/receipts`, { hash: await sign(d.xdr) });
expect(bi.chain.phase === "OPEN", "owner-only intent open for 2 USDC");
const plan = await ok(`${base}/intents/${bi.id}/funding-plans`, { useTreasury: false, useWallet: false });
const option = plan.options.find((o: any) => o.id === "bridge:base-wallet");
expect(!!option && option.executable && option.usdcNewDebt === "0" && option.usdcUncovered === "0", "the plan offers the owner's own Base USDC, bridged, with no new debt");
expect(plan.recommended === "bridge:base-wallet", "and recommends it: no loan is needed");
const leg = option.legs.find((l: any) => l.kind === "bridge");
await ok(`${base}/intents/${bi.id}/funding-plans/${plan.id}/approve`, { hash: plan.hash, option: option.id });
note("bridge plan approved", { plan: plan.id, gross: leg.gross, maxFee: leg.fees, legs: option.legs.map((l: any) => `${l.kind} ${l.usdc}${l.source ? ` (${l.source})` : ""}`) });

const { calls } = await ok<{ calls: { to: Hex; data: Hex; summary: string }[] }>("/api/bridge/burn", { direction: "to_stellar", amount: leg.gross });
let burnTx: Hex | null = null;
for (const c of calls) {
  const hash = await baseWallet.sendTransaction({ to: c.to, data: c.data });
  const r = await basePublic.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${c.summary} reverted`);
  burnTx = hash;
  note(`base: ${c.summary}`, { tx: hash });
}
const transfer = await ok<{ id: string }>("/api/transfers", { direction: "to_stellar", burnTx });
expect((await call(`${base}/intents/${bi.id}/bridges`, { plan: plan.id, transfer: "00000000-0000-4000-8000-000000000000" })).status !== 200, "a transfer that is not the owner's is refused");
await ok(`${base}/intents/${bi.id}/bridges`, { plan: plan.id, transfer: transfer.id });
let iv = await ok(`${base}/intents/${bi.id}`);
expect(iv.bridges.length === 1 && iv.bridges[0].transfer === transfer.id, "the transfer is tied to the intent's approved plan");
const burnedAt = Date.now();

// ----- Variable bill, while the USDC crosses -----
const view = () => ok(`${base}/agent`);
async function untilClock(what: string, done: (v: any) => boolean, maxMs = 300_000) {
  const t = Date.now();
  for (;;) {
    const r = await tick();
    const v = await view();
    if (done(v)) { note(`clock: ${what}`, { ticks: r.outcomes, lastOutcome: v.state.lastOutcome }); return v; }
    if (Date.now() - t > maxMs) throw new Error(`timed out waiting for: ${what}; last outcome ${v.state.lastOutcome}; steps ${JSON.stringify(v.runs[0]?.steps)}`);
    await sleep(5000);
  }
}
const pd = await ok(`${base}/agent/policy-drafts`, { maxPayment: "5", cashTarget: "0", maxNewDebt: "0", routes: ["wallet"], intervalSecs: 60 });
await ok(`${base}/agent/policy-confirm`, { draft: pd.draft, signature: signText(pd.message) });
const due = new Date(Date.now() + 30 * 60_000);
const bd = await ok(`${base}/obligations/drafts`, { grant: g.grant, recipient: vendor, amount: "5", variable: true, label: "Utilities", firstDueAt: due.toISOString(), leadMinutes: 60, graceMinutes: 60 });
expect(bd.message.includes("Pay up to 5 USDC") && bd.message.includes("You sign each payment's exact amount"), "the bill text the owner signs names a cap, not an amount");
await ok(`${base}/obligations/${bd.draft}/confirm`, { signature: signText(bd.message) });
await ok(`${base}/agent/start`, {});
note("owner signed policy and a variable bill; agent started", { cap: "5", dueAt: due.toISOString() });
const occOf = (v: any) => v.obligations.find((o: any) => o.id === bd.draft).occurrences[0];
let v = await untilClock("waiting for the amount, nothing opened", (x) => x.state.lastOutcome === "WAIT_OWNER");
expect(!occOf(v).intent && occOf(v).status === "scheduled" && occOf(v).amount === null, "no intent without a signed amount");
expect(v.alerts.filter((a: any) => !a.resolvedAt && a.kind === "amount-needed").length === 1, "one 'set the amount' alert");
await tick(); await tick();
v = await view();
expect(v.alerts.find((a: any) => a.kind === "amount-needed").seen === 1 && !occOf(v).intent, "more ticks: still one alert, still nothing opened");

const occ = occOf(v).id;
expect((await call(`${base}/occurrences/${occ}/amount-drafts`, { amount: "6" })).data.code === "OVER_BILL_CAP", "an amount above the cap is refused");
const ad = await ok(`${base}/occurrences/${occ}/amount-drafts`, { amount: "2" });
expect(ad.message.includes("Pay exactly 2 USDC") && ad.message.includes("Payment: "), "the amount text names the exact figure and this one payment");
expect((await call(`${base}/occurrences/${occ}/amount-confirm`, { amount: "2.5", signature: signText(ad.message) })).data.code === "BAD_SIGNATURE", "a signature over another amount is refused");
await ok(`${base}/occurrences/${occ}/amount-confirm`, { amount: "2", signature: signText(ad.message) });
note("owner signed the amount", { amount: "2" });
const before = await usdcOf(vendor);
v = await untilClock("agent opened, reserved and settled exactly 2", (x) => occOf(x).status === "settled");
const paid = await ok(`${base}/intents/${occOf(v).intent}`);
const after = await usdcOf(vendor);
expect(paid.amount === "2" && paid.by === "agent" && paid.status === "settled", "the agent's intent was for exactly 2 USDC, not the cap");
expect(diff(before, after) === 2, `vendor received exactly 2 USDC (${before} → ${after})`);
expect(v.alerts.find((a: any) => a.kind === "amount-needed").resolvedAt !== null, "the alert resolved itself");
expect((await call(`${base}/occurrences/${occ}/amount-drafts`, { amount: "3" })).data.code === "ALREADY_OPEN", "once opened, the amount can no longer change");
note("variable bill paid", { openTx: paid.openTx, settleTx: paid.settleTx, receipts: paid.receipts.map((r: any) => `${r.kind} ${r.txHash}`) });
await ok(`${base}/agent/stop`, {});

// ----- Bridge leg, part 2: Circle attests, the owner receives on Stellar, deposits and settles -----
const until = async (what: string, done: (b: any) => boolean, maxMs = 45 * 60_000) => {
  const t = Date.now();
  for (;;) {
    iv = await ok(`${base}/intents/${bi.id}`);
    const b = iv.bridges[0];
    if (done(b)) { note(`bridge: ${what}`, { state: b.state, minutesSinceBurn: Math.round((Date.now() - burnedAt) / 60_000) }); return b; }
    if (["BURN_FAILED", "BLOCKED"].includes(b.state)) throw new Error(`bridge ${b.state}: ${b.error}`);
    if (Date.now() - t > maxMs) throw new Error(`timed out waiting for: ${what}; state ${b.state}`);
    await sleep(20_000);
  }
};
await until("Circle attested", (b) => b.state === "ATTESTED");
const walletBefore = await usdcOf(owner.publicKey());
const { xdr: mintXdr } = await ok(`/api/transfers/${transfer.id}/mint`);
const mintTx = await sign(mintXdr);
await ok(`/api/transfers/${transfer.id}/mint`, { mintTx });
const arrived = await until("arrived in the owner's Stellar wallet", (b) => b.state === "COMPLETE");
const walletAfter = await usdcOf(owner.publicKey());
const rec = iv.receipts.filter((r: any) => r.kind === "bridge");
expect(rec.length === 1 && rec[0].txHash === mintTx, "one bridge receipt, for the mint on Stellar");
expect(diff(walletBefore, walletAfter) === Number(arrived.arrived) && Number(arrived.arrived) >= 2, `the owner's wallet received ${arrived.arrived} USDC`);
iv = await ok(`${base}/intents/${bi.id}`);
expect(iv.receipts.filter((r: any) => r.kind === "bridge").length === 1, "reading the intent again records nothing twice");

const dep = await ok(`${base}/intents/${bi.id}/deposit-drafts`, {});
const funded = await ok(`${base}/intents/${bi.id}/receipts`, { hash: await sign(dep.xdr), plan: plan.id });
expect(funded.chain.phase === "FUNDED" && funded.plan.status === "completed", "deposited: intent FUNDED, plan completed");
const vb = await usdcOf(vendor);
const st = await ok(`${base}/intents/${bi.id}/settle`, {});
const settleTx = await sign(st.xdr);
const settled = await ok(`${base}/intents/${bi.id}/receipts`, { hash: settleTx });
expect(settled.status === "settled" && diff(vb, await usdcOf(vendor)) === 2, "settled: the vendor received exactly 2 USDC");
note("bridged intent settled", { receipts: settled.receipts.map((r: any) => ({ kind: r.kind, amount: r.amount, tx: r.txHash })) });

writeFileSync("evidence/testnet-bills-bridge.json", JSON.stringify({
  observedAt: new Date().toISOString(), network: "stellar-testnet and base-sepolia", app: "local dev server, its Postgres and the local bridge worker", contract: acct.contract,
  burnTx, mintTx, settleTx, variableBill: { openTx: paid.openTx, settleTx: paid.settleTx },
  note: "Owner steps signed by the throwaway owner keys. The variable bill was paid by the agent's grant key on the clock alone, after the owner signed its amount.",
  steps: log,
}, null, 2) + "\n");
console.log("\nVariable bills and the in-intent bridge verified. Evidence: evidence/testnet-bills-bridge.json");
process.exit(0);
