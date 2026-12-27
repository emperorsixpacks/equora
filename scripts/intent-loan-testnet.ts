/**
 * A LOAN-FUNDED liquidity intent, end to end, through the HTTP API of a running web app (default
 * http://localhost:3000) on Stellar TESTNET. A 5 USDC intent has 2 USDC of treasury cash; the owner
 * keeps their wallet cash out of it, so the deterministic plan funds the other 3 with one native XOXNO
 * loan. The owner approves that exact plan revision, supplies XLM and borrows 3 USDC to their own
 * wallet, deposits it into the intent, and the grant's key settles exactly 5 USDC. The debt is then
 * shown and closed on its own: repaid in full on XOXNO and the XLM withdrawn. Every owner step is
 * signed by the throwaway owner key in .env.testnet, standing in for the wallet.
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
type XAccount = { id: string; spoke: number; collateralXlm: string; debtUsdc: string; healthWad: string | null };
const xview = () => ok<{ spoke: number; accounts: XAccount[]; debtGate: string | null }>("/api/xoxno");
/** An owner-signed XOXNO step, confirmed by the app against chain. */
const xstep = async (body: Record<string, unknown>) => {
  const { xdr } = await ok<{ xdr: string }>("/api/xoxno", body);
  const hash = await sign(xdr);
  return { hash, accounts: (await ok<{ accounts: XAccount[] }>("/api/xoxno", { action: "confirm", hash })).accounts };
};
const UNIT = 10_000_000n;
const fmt7 = (v: bigint) => { const f = (v % UNIT).toString().padStart(7, "0").replace(/0+$/, ""); return `${v / UNIT}${f ? `.${f}` : ""}`; };
/** The owner's wallet USDC as Horizon reports it, in 7-decimal units. */
const walletUsdc = async () => {
  const a = await (await fetch(`https://horizon-testnet.stellar.org/accounts/${owner.publicKey()}`)).json();
  const b = a.balances.find((x: any) => x.asset_code === "USDC" && x.asset_issuer === n.usdcIssuer);
  return BigInt(String(b?.balance ?? "0").replace(".", ""));
};

// Treasury with 2.5 USDC (2 usable above the 0.5 floor) and a grant that may pay the vendor 5.
await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "6" })).xdr);
const created = await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20", floor: "0.5", periodDays: 30 })).xdr);
const acct = await ok("/api/credit-accounts", { action: "confirm", hash: created, name: "Loan-funded intent" });
const base = `/api/credit-accounts/${acct.id}`;
await sign((await ok(`${base}/deposit-drafts`, { amount: "2.5" })).xdr);
const vendorA = await vendor();
const g = await ok(`${base}/grants/drafts`, { label: "Invoice agent", maxPerPayment: "5", periodCap: "10", periodDays: 30, validDays: 3, recipients: [{ address: vendorA, label: "Hosting vendor" }] });
await ok(`${base}/grants/${g.grant}/confirm`, { hash: await sign(g.xdr) });
note("treasury ready", { contract: acct.contract, cash: "2.5", floor: "0.5" });

// 1. The obligation.
const d = await ok(`${base}/intents/drafts`, { grant: g.grant, recipient: vendorA, amount: "5", purpose: "invoice INV-4100", ttlMinutes: 90, idempotencyKey: `loan-${randomBytes(6).toString("hex")}` });
const i = d.intent.id;
let v = await ok(`${base}/intents/${i}/receipts`, { hash: await sign(d.xdr) });
expect(v.chain.phase === "OPEN", "5 USDC intent open on chain");
note("intent opened", { intentId: v.intentId, tx: v.openTx, digest: v.digest });

// 2. The plan, with the owner's wallet cash held back: 2 from the treasury, 3 from one XOXNO loan.
const plan = await ok(`${base}/intents/${i}/funding-plans`, { useWallet: false });
const loan = plan.options.find((o: any) => o.id === "borrow:xoxno");
expect(plan.recommended === "borrow:xoxno" && !!loan, "plan recommends one XOXNO loan for the residual");
const legs = loan.legs.map((l: any) => `${l.kind} ${l.usdc}${l.kind !== "borrow" && l.source ? ` (${l.source})` : ""}`);
expect(JSON.stringify(legs) === JSON.stringify(["reserve_cash 2 (treasury)", "borrow 3", "deposit 3 (borrow:xoxno)"]), `legs: ${legs.join(", ")}`);
expect(loan.legs.filter((l: any) => l.kind === "borrow").length === 1, "exactly one borrow leg");
note("plan quoted", {
  revision: plan.revision, hash: plan.hash, recommended: plan.recommended, legs, newDebt: loan.usdcNewDebt,
  borrowApy: loan.legs[1].borrowApy, interest30d: loan.interest30d, risks: loan.legs[1].risks,
  alternatives: plan.options.map((o: any) => ({ id: o.id, leavesMissing: o.usdcUncovered, newDebt: o.usdcNewDebt })),
  excluded: plan.excluded.map((e: any) => ({ route: e.routeId, why: e.reasons })),
});
await ok(`${base}/intents/${i}/funding-plans/${plan.id}/approve`, { hash: plan.hash, option: "borrow:xoxno" });
note("owner approved plan revision", { plan: plan.id, option: "borrow:xoxno" });

// 3. Leg 1: treasury cash.
v = await ok(`${base}/intents/${i}/receipts`, { hash: await sign((await ok(`${base}/intents/${i}/reserve-drafts`, { amount: "2" })).xdr), plan: plan.id });
expect(v.chain.phase === "PARTIALLY_FUNDED" && v.chain.remaining === "3", "2 reserved, 3 missing");
note("treasury cash reserved", { tx: v.receipts.at(-1).txHash, reserved: v.chain.reserved });

// 4. Leg 2: the loan, to the owner's own wallet. Supply just enough XLM for Equora's 35% cap.
const xv = await xview();
expect(xv.debtGate === null, "XOXNO borrowing is open on testnet");
let xa = xv.accounts.filter((a) => a.spoke === xv.spoke).sort((a, b) => Number(BigInt(b.debtUsdc) > 0n) - Number(BigInt(a.debtUsdc) > 0n))[0] ?? null;
const debtBefore = BigInt(xa?.debtUsdc ?? "0");
const walletBefore = await walletUsdc();
const q = await ok<{ xlmNeeded: string; blockers: string[] }>("/api/xoxno", { action: "quote", borrow: "3", account: xa?.id });
if (BigInt(q.xlmNeeded) > 0n) {
  const xlm = fmt7(BigInt(q.xlmNeeded) + UNIT);
  const s = await xstep({ action: "supply", amount: xlm, account: xa?.id });
  const prior = xa;
  xa = prior ? s.accounts.find((a) => a.id === prior.id)! : s.accounts.filter((a) => a.spoke === xv.spoke && !xv.accounts.some((o) => o.id === a.id))[0]!;
  note("owner supplied XLM to XOXNO", { xlm, tx: s.hash, xoxnoAccount: xa.id });
}
const b = await xstep({ action: "borrow", account: xa!.id, amount: "3" });
xa = b.accounts.find((a) => a.id === xa!.id)!;
const borrowed = BigInt(xa.debtUsdc) - debtBefore;
expect(borrowed >= 30_000_000n, `XOXNO debt rose by ${Number(borrowed) / 1e7} USDC`);
const walletAfter = await walletUsdc();
expect(walletAfter - walletBefore === 30_000_000n, `3 USDC landed in the owner's wallet (${fmt7(walletBefore)} → ${fmt7(walletAfter)})`);
note("owner borrowed 3 USDC on XOXNO to their own wallet", { tx: b.hash, xoxnoAccount: xa.id, debtUsdc: fmt7(BigInt(xa.debtUsdc)), collateralXlm: fmt7(BigInt(xa.collateralXlm)), health: xa.healthWad ? (Number(BigInt(xa.healthWad) / 10n ** 14n) / 1e4).toFixed(2) : null });

// 5. Leg 3: the borrowed USDC goes into the intent. Only now is it funded.
const dep = await ok(`${base}/intents/${i}/deposit-drafts`, {});
expect(dep.amount === "3", "deposit is exactly the missing 3");
v = await ok(`${base}/intents/${i}/receipts`, { hash: await sign(dep.xdr), plan: plan.id });
expect(v.chain.phase === "FUNDED" && v.plan.status === "completed", "FUNDED; plan completed");
note("borrowed USDC deposited into the intent: FUNDED", { tx: v.receipts.at(-1).txHash, reserved: v.chain.reserved });

// 6. Settlement by the grant's key, no owner signature.
v = await ok(`${base}/intents/${i}/settle`, {});
expect(v.status === "settled" && v.chain.state === "Settled", "settled by the grant's key");
expect(v.receipts.filter((r: any) => r.kind === "settle").length === 1 && v.receipts.find((r: any) => r.kind === "settle").by !== "owner", "one settlement, signed by the delegate");
note("delegate settled exactly 5 USDC", { tx: v.settleTx });
const again = await ok(`${base}/intents/${i}/settle`, {});
expect(again.settleTx === v.settleTx, "a second settle returns the same receipt");

// 7. The debt is the owner's, separate from the payment: repay it on XOXNO and take the XLM back.
const still = (await xview()).accounts.find((a) => a.id === xa!.id)!;
expect(BigInt(still.debtUsdc) > 0n, "the loan is still owed after the intent settled");
const rp = await xstep({ action: "repay", account: xa!.id, amount: "full" });
const repaid = rp.accounts.find((a) => a.id === xa!.id);
expect(!repaid || BigInt(repaid.debtUsdc) === 0n, "XOXNO debt repaid in full");
note("owner repaid the XOXNO loan in full", { tx: rp.hash });
const wd = await xstep({ action: "withdraw", account: xa!.id, amount: "all" });
const left = wd.accounts.find((a) => a.id === xa!.id);
expect(!left || BigInt(left.collateralXlm) === 0n, "all XLM collateral withdrawn");
note("owner withdrew all XLM collateral", { tx: wd.hash });

note("owner withdrew the treasury floor", { tx: await sign((await ok(`${base}/withdraw-drafts`, { amount: "0.5" })).xdr) });

writeFileSync("evidence/testnet-intent-loan.json", JSON.stringify({
  observedAt: new Date().toISOString(), network: "stellar-testnet", app: "local dev server", contract: acct.contract, xoxnoAccount: xa!.id,
  note: "Owner-signed steps signed by the throwaway owner key in place of a wallet. The loan is real XOXNO testnet debt, opened and closed by the owner; settlement signed by the grant's sealed key.",
  steps: log,
}, null, 2) + "\n");
console.log("\nLoan-funded intent verified. Evidence: evidence/testnet-intent-loan.json");
