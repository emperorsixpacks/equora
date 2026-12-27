/**
 * The autonomous treasury agent on Stellar TESTNET, with no chat, through the HTTP API of a running
 * web app (default http://localhost:3000) and its scheduler endpoint as the only clock.
 *
 * Phase 1 (setup, then only the clock): a fresh treasury holds 3 USDC with a 1 USDC floor. The owner
 * gives the agent a grant that may open, reserve and settle (not pay), signs an operating policy and a
 * one-off 5 USDC bill due soon, and starts the agent. From then on only the clock calls in. The agent
 * opens the bill as an intent, reserves the 2 free USDC, and raises one approval for the missing 3.
 * Duplicate clock calls run in parallel and open nothing twice. The state is written to a file.
 *
 * Between phases, restart the web app. Phase 2 checks the state survived, ticks again (still one
 * intent, one approval), then the owner approves the plan and deposits the 3 from their wallet. The
 * clock alone settles it: the vendor receives exactly 5 USDC, signed by the grant's key. More duplicate
 * triggers change nothing. Last, the owner stops the agent, signs a second bill, revokes the grant and
 * starts the agent again: the second bill is blocked and nothing is paid.
 *
 *   pnpm test:agent-autonomous 1   # then restart the web app
 *   pnpm test:agent-autonomous 2
 *
 * Every owner step is signed by the throwaway owner key in .env.testnet, standing in for the wallet.
 * AGENT_TICK_SECRET is read from apps/web/.env.local, the same value the web app uses.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { privateKeyToAccount } from "viem/accounts";
import { cctp } from "../packages/config/src/index";
import { testnetFriendbot } from "../packages/credit/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");
const tickSecret = readFileSync("apps/web/.env.local", "utf8").match(/^AGENT_TICK_SECRET=(.+)$/m)?.[1]?.trim();
if (!tickSecret) throw new Error("Set AGENT_TICK_SECRET in apps/web/.env.local and restart the web app.");
const APP = process.env.APP_URL ?? "http://localhost:3000";
const STATE = process.env.AGENT_PROOF_STATE ?? ".agent-proof-state.json";
const EVIDENCE = "evidence/testnet-agent-autonomous.json";
const phase = process.argv[2] === "2" ? 2 : 1;
const n = cctp.testnet.stellar;
const server = new rpc.Server(n.rpc);
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const evm = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);

type State = { base: string; contract: string; grant: string; vendor: string; bill: string; occurrence: string; intent: string; approval: string; log: Record<string, unknown>[] };
const saved: State | null = phase === 2 ? JSON.parse(readFileSync(STATE, "utf8")) : null;
let cookie = "";
const log: Record<string, unknown>[] = saved?.log ?? [];

async function call<T = any>(path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(APP + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: APP, cookie, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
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
const expect = (cond: boolean, what: string) => { if (!cond) throw new Error(`FAILED: ${what}`); log.push({ step: "check", check: what }); console.log("ok", what); };
const note = (step: string, d: Record<string, unknown> = {}) => { log.push({ step, ...d }); console.log(step, JSON.stringify(d)); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function sign(xdr: string) {
  const tx = TransactionBuilder.fromXDR(xdr, n.passphrase);
  tx.sign(owner);
  const sent = await server.sendTransaction(tx);
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(r.status);
  return sent.hash;
}
/** SEP-53, as the owner's Stellar wallet signs plain text. */
const signText = (message: string) => Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64");
/** The clock: exactly what the monitor worker sends. No session, no owner. */
const tick = async () => {
  const r = await call<{ ran: number; outcomes: string[] }>("/api/agent/tick", {}, { authorization: `Bearer ${tickSecret}`, cookie: "" });
  if (r.status !== 200) throw new Error(`tick → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};
const usdcOf = async (who: string) => {
  const a = await (await fetch(`https://horizon-testnet.stellar.org/accounts/${who}`)).json();
  return String(a.balances.find((x: any) => x.asset_code === "USDC" && x.asset_issuer === n.usdcIssuer)?.balance ?? "0");
};

let S: State;
const view = () => ok(`${S!.base}/agent`);
const occ = (v: any, bill = S.bill) => v.obligations.find((o: any) => o.id === bill).occurrences[0];
/** Ticks the clock (only) until `done` holds or the time runs out. */
async function untilClock(what: string, done: (v: any) => boolean, maxMs = 240_000) {
  const t = Date.now();
  for (;;) {
    const r = await tick();
    const v = await view();
    if (done(v)) { note(`clock: ${what}`, { ticks: r.outcomes, lastOutcome: v.state.lastOutcome }); return v; }
    if (Date.now() - t > maxMs) throw new Error(`timed out waiting for: ${what}; last outcome ${v.state.lastOutcome}; steps ${JSON.stringify(v.runs[0]?.steps)}`);
    await sleep(5000);
  }
}
const intentsOf = async () => (await ok<{ intents: any[] }>(`${S.base}/intents`)).intents.filter((i: any) => i.recipient === S.vendor);
const stepsOf = (v: any) => v.runs.flatMap((r: any) => r.steps ?? []);

async function signIn() {
  cookie = "";
  const { nonce, message } = await ok<{ nonce: string; message: string }>("/api/auth/challenge", { base: evm.address, stellar: owner.publicKey() });
  await ok("/api/auth/verify", { nonce, baseSignature: await evm.signMessage({ message }), stellarSignature: signText(message) });
  expect(cookie.length > 0, "owner signed in with both wallets");
}

if (phase === 1) {
  expect((await call("/api/agent/tick", {}, { authorization: "Bearer wrong", cookie: "" })).status === 401, "the clock endpoint refuses a wrong secret");
  await signIn();

  // Treasury: 3 USDC, 1 protected, so 2 are free.
  await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "6" })).xdr);
  const created = await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20", floor: "1", periodDays: 30 })).xdr);
  const acct = await ok("/api/credit-accounts", { action: "confirm", hash: created, name: "Autonomous treasury" });
  const base = `/api/credit-accounts/${acct.id}`;
  await sign((await ok(`${base}/deposit-drafts`, { amount: "3" })).xdr);
  const v0 = Keypair.random();
  await testnetFriendbot(v0.publicKey());
  const tl = new TransactionBuilder(await server.getAccount(v0.publicKey()), { fee: "1000", networkPassphrase: n.passphrase })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", n.usdcIssuer) })).setTimeout(60).build();
  tl.sign(v0);
  await server.pollTransaction((await server.sendTransaction(tl)).hash, { attempts: 30 });
  const vendor = v0.publicKey();

  // The agent's authority: open, reserve, settle; no direct pay.
  const g = await ok(`${base}/grants/drafts`, { label: "Treasury agent", maxPerPayment: "5", periodCap: "10", periodDays: 30, validDays: 3, recipients: [{ address: vendor, label: "Hosting vendor" }], actions: ["open", "reserve", "settle"] });
  await ok(`${base}/grants/${g.grant}/confirm`, { hash: await sign(g.xdr) });
  const detail = await ok(`${base}/overview`);
  const gv = detail.grants.find((x: any) => x.id === g.grant);
  expect(JSON.stringify(gv.onChain.actions) === JSON.stringify(["open", "reserve", "settle"]) && gv.onChain.flags, "grant on chain may open, reserve and settle, and not pay");
  note("treasury ready", { contract: acct.contract, cash: "3", floor: "1", grantTx: gv.createTx });
  S = { base, contract: acct.contract, grant: g.grant, vendor, bill: "", occurrence: "", intent: "", approval: "", log };

  // Owner-signed policy and bill: plain text, no transaction.
  const pd = await ok(`${base}/agent/policy-drafts`, { maxPayment: "5", cashTarget: "0", maxNewDebt: "3", routes: ["wallet", "xoxno"], intervalSecs: 60 });
  expect((await call(`${base}/agent/policy-confirm`, { draft: pd.draft, signature: signText(pd.message + " ") })).status !== 200, "a signature over different text is refused");
  await ok(`${base}/agent/policy-confirm`, { draft: pd.draft, signature: signText(pd.message) });
  const due = new Date(Date.now() + 30 * 60_000);
  const bd = await ok(`${base}/obligations/drafts`, { grant: g.grant, recipient: vendor, amount: "5", label: "Hosting invoice", firstDueAt: due.toISOString(), leadMinutes: 60, graceMinutes: 60 });
  await ok(`${base}/obligations/${bd.draft}/confirm`, { signature: signText(bd.message) });
  S.bill = bd.draft;
  note("owner signed policy and bill", { policyRevision: pd.revision, bill: "5 USDC once", dueAt: due.toISOString() });
  await ok(`${base}/agent/start`, {});
  note("agent started; from here only the clock calls in until the owner funds");

  // Only the clock from now on.
  let v = await untilClock("intent opened and 2 USDC reserved; approval raised for 3", (x) => x.approvals.some((a: any) => a.status === "open"));
  const o = occ(v);
  const ap = v.approvals.find((a: any) => a.status === "open");
  S.occurrence = o.id; S.intent = o.intent; S.approval = ap.id;
  const i = await ok(`${base}/intents/${o.intent}`);
  expect(i.by === "agent" && i.chain.phase === "PARTIALLY_FUNDED" && i.chain.reserved === "2" && i.chain.remaining === "3", "agent opened 5 USDC, reserved 2 of free cash, 3 missing");
  expect(ap.missing === "3" && ap.options.length > 0, `one approval for exactly 3 USDC with ${ap.options.length} option(s)`);
  expect(v.alerts.filter((x: any) => !x.resolvedAt && x.kind === "shortfall").length === 1, "one open shortfall alert");
  note("agent acted on chain", { openTx: i.openTx, reserveTx: i.receipts.find((r: any) => r.kind === "reserve")?.txHash, approval: ap.id, recommended: ap.recommended, options: ap.options });

  // Duplicate triggers in parallel.
  await Promise.all([tick(), tick(), tick(), call(`${base}/agent/run-now`, {})]);
  v = await view();
  expect((await intentsOf()).length === 1, "four parallel triggers: still one intent");
  expect(v.approvals.filter((a: any) => a.status === "open").length === 1, "still one open approval");
  expect(v.alerts.filter((x: any) => x.kind === "shortfall").length === 1 && v.alerts.find((x: any) => x.kind === "shortfall").seen === 1, "the repeated runs raised the shortfall alert once");
  writeFileSync(STATE, JSON.stringify({ ...S, log }, null, 2));
  console.log(`\nPhase 1 done. Restart the web app, then run phase 2. State: ${STATE}`);
} else {
  S = saved!;
  // After a restart of the web app: same state, nothing doubled. Owner sessions do not survive it; the agent's state is in the database.
  await signIn();
  let v = await view();
  expect(occ(v).intent === S.intent && v.approvals.some((a: any) => a.id === S.approval && a.status === "open"), "after the restart: same intent, same open approval");
  await tick(); await tick();
  v = await view();
  expect((await intentsOf()).length === 1 && v.approvals.filter((a: any) => a.status === "open").length === 1, "ticks after the restart open nothing new");
  note("web app restarted; state intact");

  // The owner approves and funds the missing 3 from their wallet. This is their only payment signature.
  const i = await ok(`${S.base}/intents/${S.intent}`);
  const option = i.plan.options.find((x: any) => x.id === i.plan.recommended && Number(x.usdcNewDebt) === 0) ?? i.plan.options.find((x: any) => Number(x.usdcNewDebt) === 0 && Number(x.usdcUncovered) === 0);
  expect(!!option, `a no-debt option covers the gap (${option?.id})`);
  await ok(`${S.base}/intents/${S.intent}/funding-plans/${i.plan.id}/approve`, { hash: i.plan.hash, option: option.id });
  const dep = await ok(`${S.base}/intents/${S.intent}/deposit-drafts`, {});
  expect(dep.amount === "3", "deposit is exactly the missing 3");
  const fund = await ok(`${S.base}/intents/${S.intent}/receipts`, { hash: await sign(dep.xdr), plan: i.plan.id });
  expect(fund.chain.phase === "FUNDED", "intent FUNDED");
  note("owner approved and deposited 3 USDC", { option: option.id, tx: fund.receipts.at(-1).txHash });
  const before = await usdcOf(S.vendor);

  // Only the clock settles it.
  v = await untilClock("agent settled the funded intent", (x) => occ(x).status === "settled");
  const done = await ok(`${S.base}/intents/${S.intent}`);
  const after = await usdcOf(S.vendor);
  expect(done.status === "settled" && done.receipts.filter((r: any) => r.kind === "settle").length === 1, "settled once");
  expect(Number(after) - Number(before) === 5, `vendor received exactly 5 USDC (${before} → ${after})`);
  expect(v.approvals.find((a: any) => a.id === S.approval).status !== "open", "the approval closed itself");
  expect(v.alerts.filter((x: any) => !x.resolvedAt).length === 0, "the shortfall alert resolved itself once paid");
  note("settled by the grant's key, with no owner signature", { settleTx: done.settleTx });

  await Promise.all([tick(), tick(), call(`${S.base}/agent/run-now`, {})]);
  expect((await intentsOf()).length === 1 && (await usdcOf(S.vendor)) === after, "more triggers after settlement: no second intent, no second payout");

  // Revoke: a later bill cannot be acted on.
  await ok(`${S.base}/agent/stop`, {});
  const bd = await ok(`${S.base}/obligations/drafts`, { grant: S.grant, recipient: S.vendor, amount: "1", label: "Second invoice", firstDueAt: new Date(Date.now() + 30 * 60_000).toISOString(), leadMinutes: 60 });
  await ok(`${S.base}/obligations/${bd.draft}/confirm`, { signature: signText(bd.message) });
  const rv = await ok(`${S.base}/grants/${S.grant}/revoke-drafts`, {});
  const revokeTx = await sign(rv.xdr);
  await ok(`${S.base}/grants/${S.grant}/revoke-confirm`, { hash: revokeTx });
  await ok(`${S.base}/agent/start`, {});
  note("owner revoked the grant on chain, with a second bill pending", { revokeTx });
  v = await untilClock("second bill blocked", (x) => occ(x, bd.draft).status === "blocked" || stepsOf(x).some((s: any) => !s.ok && /REVOKED/.test(s.detail)), 120_000);
  const o2 = occ(v, bd.draft);
  expect(!o2.intent || (await ok(`${S.base}/intents/${o2.intent}`)).chain?.state !== "Open", "no intent was opened for the second bill");
  expect((await intentsOf()).length === 1 && (await usdcOf(S.vendor)) === after, "after revoke: nothing opened, nothing paid");
  expect(v.alerts.some((x: any) => !x.resolvedAt && x.kind === "blocked" && x.severity === "danger"), "a blocked-payment alert is open");
  expect(v.state.degraded.includes("NO_LIVE_GRANT"), "the console shows the agent degraded: no live grant");
  note("second bill blocked after revoke", { status: o2.status, reason: o2.reason, alerts: v.alerts.filter((x: any) => !x.resolvedAt).map((x: any) => x.title), degraded: v.state.degraded });

  const report = v.reports[0];
  writeFileSync(EVIDENCE, JSON.stringify({
    observedAt: new Date().toISOString(), network: "stellar-testnet", app: "local dev server; the clock is POST /api/agent/tick, as the monitor worker sends it", contract: S.contract,
    note: "Owner steps (account, grant, policy and bill signatures, the one deposit, the revoke) were signed by the throwaway owner key in place of a wallet. Opening, reserving and settling were done by the agent on schedule with the grant's sealed key, with no chat.",
    report: report?.report ?? null,
    steps: log,
  }, null, 2) + "\n");
  if (existsSync(STATE)) writeFileSync(STATE, "{}\n");
  console.log(`\nAutonomous treasury agent verified. Evidence: ${EVIDENCE}`);
}
