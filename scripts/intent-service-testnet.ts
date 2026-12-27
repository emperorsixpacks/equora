/**
 * Runs liquidity intents through the SERVICE on Stellar TESTNET against a local Postgres: the code the
 * web API calls. The owner key in .env.testnet stands in for the owner's wallet and signs only the
 * unsigned transactions the service returns; settlement is signed by the grant's sealed delegate key.
 *
 * The V4 demo: a 5 USDC intent to one vendor; a deterministic plan takes 2 USDC of treasury cash and
 * 3 USDC from the owner's wallet; the owner approves it, reserves and deposits; the delegate settles
 * with no owner signature; replays and an underfunded settle are refused; a revoked intent is
 * released and an owner-only intent cancelled. No borrow route is quoted here: this proves owned cash.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { cctp } from "../packages/config/src/index";
import { CreditError, createCredit, testnetFriendbot } from "../packages/credit/src/index";
import { createCreditStore } from "../packages/credit/src/store";
import { createCreditService } from "../packages/credit/src/service";
import { TESTNET_WASM } from "../packages/credit/src/setup";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");

const n = cctp.testnet.stellar;
const asset = new Asset("USDC", n.usdcIssuer);
const credit = createCredit({ name: "testnet", rpcUrl: n.rpc, passphrase: n.passphrase, usdc: asset.contractId(n.passphrase), usdcIssuer: n.usdcIssuer, wasmHash: TESTNET_WASM });
const store = createCreditStore(process.env.DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora");
const key = randomBytes(32);
const svc = createCreditService({ credit, store, env: "testnet", key: () => key, flags: { mainnetWrites: false, delegatePayments: true } });
const I = svc.intents;
const server = new rpc.Server(n.rpc);
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const me = owner.publicKey();
const log: Record<string, unknown>[] = [];

async function sign(xdr: string) {
  const tx = TransactionBuilder.fromXDR(xdr, n.passphrase);
  tx.sign(owner);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("rejected");
  const r = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (r.status !== "SUCCESS") throw new Error(r.status);
  return sent.hash;
}
const step = (s: string, d: Record<string, unknown> = {}) => { console.log(s, JSON.stringify(d)); log.push({ step: s, ...d }); };
const expect = (cond: boolean, what: string) => { if (!cond) throw new Error(`FAILED: ${what}`); };
async function refused(what: string, code: string, p: Promise<unknown>) {
  try { await p; } catch (e) {
    if (e instanceof CreditError && e.code === code) return step(`refused: ${what}`, { code });
    throw e;
  }
  throw new Error(`FAILED: ${what} was not refused`);
}

await store.migrate();
if ((await credit.usdcBalance(me)) < 70_000_000n) { await sign((await svc.draftTestUsdc(me, "7")).xdr); step("bought testnet USDC"); }

const deployHash = await sign((await svc.draftAccount(me, { windowCap: "20", floor: "0.5", periodDays: 30 })).xdr);
const acct = (await svc.confirmAccount(me, deployHash, "Treasury"))!;
step("treasury confirmed from chain", { contract: acct.contract, tx: deployHash });
step("owner deposits 2.5 USDC of cash", { tx: await sign((await svc.draftDeposit(me, acct.id, "2.5")).xdr) });

const vendor = Keypair.random();
await testnetFriendbot(vendor.publicKey());
const trust = new TransactionBuilder(await server.getAccount(vendor.publicKey()), { fee: "1000", networkPassphrase: n.passphrase })
  .addOperation(Operation.changeTrust({ asset })).setTimeout(60).build();
trust.sign(vendor);
await server.pollTransaction((await server.sendTransaction(trust)).hash, { attempts: 30 });

const gd = await svc.draftGrant(me, acct.id, { label: "Vendor payments", maxPerPayment: "5", periodCap: "10", periodDays: 30, validDays: 7, recipients: [{ address: vendor.publicKey(), label: "Hosting vendor" }] });
const grantTx = await sign(gd.xdr);
const g = (await svc.confirmGrant(me, acct.id, gd.grant, grantTx))!;
step("grant active with a sealed per-grant key", { grantId: g.grantId, tx: grantTx });

// 1. The intent: exactly 5 USDC to the vendor, under the grant, within the hour.
const terms = { grant: g.id, recipient: vendor.publicKey(), amount: "5", purpose: "invoice INV-2048", ttlMinutes: 60, idempotencyKey: `inv-2048-${randomBytes(4).toString("hex")}`, by: "owner" as const };
const d = await I.draft(me, acct.id, terms);
const openTx = await sign(d.xdr!);
let intent = await I.confirm(me, acct.id, d.intent.id, openTx);
expect(intent.status === "open" && intent.chain?.phase === "OPEN", "intent open on chain with nothing reserved");
step("intent opened (owner signs)", { intentId: intent.intentId, digest: intent.digest, tx: openTx, expiresAt: intent.expiresAt });
const again = await I.draft(me, acct.id, terms);
expect(again.intent.id === d.intent.id && again.xdr === null, "same key returns the same intent");
step("same idempotency key returns the same intent", { id: again.intent.id });
await refused("same key, different amount", "IDEMPOTENCY_CONFLICT", I.draft(me, acct.id, { ...terms, amount: "4" }));
const grantView = (await svc.detail(me, acct.id)).grants[0]!.onChain!;
expect(grantView.windowCommitted === "5" && grantView.windowSpent === "0", "the grant committed the full 5 at open");
step("grant committed 5 USDC of its window at open, spent 0", { windowCommitted: grantView.windowCommitted });

// 2. The plan: treasury cash first, then the wallet. Deterministic, hashed, nothing moved.
const p = await I.plan(me, acct.id, d.intent.id, async () => []);
const own = p.options.find((o: any) => o.id === "own-funds");
expect(p.recommended === "own-funds" && own.legs[0].kind === "reserve_cash" && own.legs[0].usdc === "2" && own.legs[1].kind === "deposit" && own.legs[1].usdc === "3", "plan: reserve 2 of cash, deposit 3");
step("funding plan quoted", { plan: p.id, revision: p.revision, hash: p.hash, recommended: p.recommended, legs: own.legs.map((l: any) => `${l.kind} ${l.usdc}`) });
await refused("approval with a stale hash", "PLAN_CHANGED", I.approve(me, acct.id, d.intent.id, p.id, "0".repeat(64), "own-funds"));
const approved = await I.approve(me, acct.id, d.intent.id, p.id, p.hash, "own-funds");
step("owner approves the plan revision", { plan: approved.id, status: approved.status, chosen: approved.chosen });

// 3. Leg 1: reserve 2 USDC of cash. The intent is partly funded; settlement is refused.
const r1 = await I.reserveTx(me, acct.id, d.intent.id);
expect(r1.amount === "2", "reserve defaults to the usable 2");
intent = await I.confirm(me, acct.id, d.intent.id, await sign(r1.xdr), p.id);
expect(intent.chain?.phase === "PARTIALLY_FUNDED" && intent.chain.reserved === "2" && intent.chain.blocker === "NOT_FULLY_FUNDED", "2 of 5 reserved");
step("2 USDC reserved from treasury cash", { tx: intent.receipts.at(-1)!.txHash, phase: intent.chain!.phase, remaining: intent.chain!.remaining });
await refused("settle while 3 USDC is missing", "NOT_FULLY_FUNDED", I.settle(me, acct.id, d.intent.id));
await refused("owner withdraws cash reserved for the intent", "INSUFFICIENT_FREE_CASH", svc.draftWithdraw(me, acct.id, "2.5"));

// 4. Leg 2: the owner deposits the missing 3 USDC straight into the intent.
const r2 = await I.depositTx(me, acct.id, d.intent.id);
expect(r2.amount === "3", "deposit defaults to the missing 3");
intent = await I.confirm(me, acct.id, d.intent.id, await sign(r2.xdr), p.id);
expect(intent.chain?.phase === "FUNDED" && intent.chain.blocker === "OK" && intent.plan?.status === "completed", "FUNDED, plan completed");
step("3 USDC deposited into the intent: FUNDED", { tx: intent.receipts.at(-1)!.txHash, reserved: intent.chain!.reserved, plan: intent.plan!.status });

// 5. Settlement by the grant's own key. No owner signature.
const before = await credit.usdcBalance(vendor.publicKey());
intent = await I.settle(me, acct.id, d.intent.id) as typeof intent;
const paid = (await credit.usdcBalance(vendor.publicKey())) - before;
expect(intent.status === "settled" && intent.chain?.state === "Settled" && paid === 50_000_000n, "vendor received exactly 5 USDC");
step("delegate settled the intent, no owner signature", { tx: intent.settleTx, vendorReceived: "5", by: intent.receipts.at(-1)!.by });
const replay = await I.settle(me, acct.id, d.intent.id) as typeof intent;
expect(replay.settleTx === intent.settleTx && replay.receipts.filter((r) => r.kind === "settle").length === 1, "replay returns the one settlement");
step("replayed settle returns the same receipt; one settlement on chain", { tx: replay.settleTx });
const after = (await svc.detail(me, acct.id)).grants[0]!.onChain!;
expect(after.windowSpent === "5" && after.windowCommitted === "0", "commitment became spend");
step("grant counters: 5 spent, 0 committed", { windowSpent: after.windowSpent });

// 6. Revocation: a second funded intent cannot settle; the owner releases it.
const d2 = await I.draft(me, acct.id, { ...terms, amount: "1", idempotencyKey: `inv-2049-${randomBytes(4).toString("hex")}` });
await I.confirm(me, acct.id, d2.intent.id, await sign(d2.xdr!));
await I.confirm(me, acct.id, d2.intent.id, await sign((await I.depositTx(me, acct.id, d2.intent.id)).xdr));
const rv = await svc.draftRevoke(me, acct.id, g.id);
await svc.confirmRevoke(me, acct.id, g.id, await sign(rv.xdr));
step("owner revoked the grant");
await refused("delegate settles after revocation", "GRANT_REVOKED", I.settle(me, acct.id, d2.intent.id));
const rel = await I.confirm(me, acct.id, d2.intent.id, await sign((await I.releaseTx(me, acct.id, d2.intent.id)).xdr));
expect(rel.status === "released" && rel.chain?.state === "Released", "revoked intent released");
step("revoked intent released; its 1 USDC is free cash again", { tx: rel.closeTx });

// 7. An owner-only intent, cancelled.
const d3 = await I.draft(me, acct.id, { recipient: vendor.publicKey(), amount: "0.5", purpose: "deposit refund", ttlMinutes: 30, idempotencyKey: `own-${randomBytes(4).toString("hex")}`, by: "owner" });
await I.confirm(me, acct.id, d3.intent.id, await sign(d3.xdr!));
await I.confirm(me, acct.id, d3.intent.id, await sign((await I.reserveTx(me, acct.id, d3.intent.id)).xdr));
const can = await I.cancelTx(me, acct.id, d3.intent.id);
const c3 = await I.confirm(me, acct.id, d3.intent.id, await sign(can.xdr!));
expect(c3.status === "canceled", "owner-only intent cancelled");
step("owner-only intent cancelled; reservation returned", { tx: c3.closeTx });

const v = await credit.account(acct.contract);
expect(v.reserved === 0n && v.balance === 15_000_000n, "nothing reserved, 1.5 left (2.5 + 3 + 1 - 5)");
step("owner withdraws everything", { tx: await sign((await svc.draftWithdraw(me, acct.id, "1.5")).xdr) });
expect((await credit.account(acct.contract)).balance === 0n, "treasury emptied by the owner");

writeFileSync("evidence/testnet-intent-service.json", JSON.stringify({
  observedAt: new Date().toISOString(), network: "stellar-testnet", contract: acct.contract, wasmSha256: TESTNET_WASM,
  delegate: g.delegate, vendor: vendor.publicKey(), note: "Owner-signed steps signed by the throwaway owner key in place of a wallet; settlement signed by the grant's sealed key. No borrow route was quoted.", steps: log,
}, null, 2) + "\n");
console.log(`\nIntent service verified on ${acct.contract}. Evidence: evidence/testnet-intent-service.json`);
await store.close();
