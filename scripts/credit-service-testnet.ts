/**
 * Runs the credit-account SERVICE end to end on Stellar TESTNET against a local Postgres: the same code
 * the web API calls. The owner key in .env.testnet stands in for the owner's wallet and signs only the
 * unsigned transactions the service hands back. Checks: account confirmation against chain, grant
 * creation with a sealed per-grant key, a delegated payment, idempotent replay, refusals (limit, vendor,
 * kill switch), revocation then refusal, and owner withdrawal.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Asset, Keypair, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { cctp } from "../packages/config/src/index";
import { createCredit, fromRaw, testnetFriendbot } from "../packages/credit/src/index";
import { createCreditStore } from "../packages/credit/src/store";
import { createCreditService } from "../packages/credit/src/service";
import evidence from "../evidence/testnet-credit-account.json" with { type: "json" };

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");

const n = cctp.testnet.stellar;
const asset = new Asset("USDC", n.usdcIssuer);
const credit = createCredit({ name: "testnet", rpcUrl: n.rpc, passphrase: n.passphrase, usdc: asset.contractId(n.passphrase), usdcIssuer: n.usdcIssuer, wasmHash: evidence.wasmSha256 });
const store = createCreditStore(process.env.DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora");
const key = randomBytes(32);
const flags = { mainnetWrites: false, delegatePayments: true };
const svc = createCreditService({ credit, store, env: "testnet", key: () => key, flags });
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

async function vendor() {
  const v = Keypair.random();
  await testnetFriendbot(v.publicKey());
  const tx = new TransactionBuilder(await server.getAccount(v.publicKey()), { fee: "1000", networkPassphrase: n.passphrase })
    .addOperation(Operation.changeTrust({ asset })).setTimeout(60).build();
  tx.sign(v);
  await server.pollTransaction((await server.sendTransaction(tx)).hash, { attempts: 30 });
  return v.publicKey();
}

await store.migrate();
if ((await credit.usdcBalance(me)) < 30_000_000n) { await sign((await svc.draftTestUsdc(me, "5")).xdr); step("bought testnet USDC"); }

const deployHash = await sign((await svc.draftAccount(me, { windowCap: "2", floor: "0.5", periodDays: 30 })).xdr);
const acct = (await svc.confirmAccount(me, deployHash, "Ops account"))!;
step("account confirmed from chain", { contract: acct.contract, tx: deployHash });
step("deposit", { tx: await sign((await svc.draftDeposit(me, acct.id, "3")).xdr) });

const [vendorA, vendorB] = await Promise.all([vendor(), vendor()]);
const draft = await svc.draftGrant(me, acct.id, { label: "Cloud agent", maxPerPayment: "1", periodCap: "1.5", periodDays: 30, validDays: 7, recipients: [{ address: vendorA, label: "Vendor A" }] });
const grantTx = await sign(draft.xdr);
const g = (await svc.confirmGrant(me, acct.id, draft.grant, grantTx))!;
step("grant active", { grantId: g.grantId, tx: grantTx });

const pay = (amount: string, recipient = vendorA, idempotencyKey = `k-${randomBytes(6).toString("hex")}`) =>
  svc.requestPayment(me, acct.id, { grant: g.id, recipient, amount, idempotencyKey, by: "agent", memo: "api usage" });

const first = (await pay("1", vendorA, "first-payment"))!;
expect(first.status === "confirmed", "delegated payment confirmed");
step("delegated payment, no owner signature", { tx: first.txHash, status: first.status });
const replay = (await pay("1", vendorA, "first-payment"))!;
expect(replay.id === first.id && replay.txHash === first.txHash, "same key returns the same payment");
step("replayed request returns the first receipt", { id: replay.id });
for (const [what, p] of [["over per-payment cap", pay("1.2")], ["vendor not on the grant", pay("0.1", vendorB)], ["over period cap", pay("0.6")]] as const) {
  const r = (await p)!;
  expect(r.status === "refused", what);
  step(`refused: ${what}`, { reason: r.reason });
}
flags.delegatePayments = false;
const off = (await pay("0.1"))!;
expect(off.reason === "DELEGATE_PAYMENTS_DISABLED", "kill switch");
step("refused: kill switch off", { reason: off.reason });
flags.delegatePayments = true;

const revokeTx = await sign((await svc.draftRevoke(me, acct.id, g.id)).xdr);
await svc.confirmRevoke(me, acct.id, g.id, revokeTx);
step("grant revoked", { tx: revokeTx });
const after = (await pay("0.1"))!;
expect(after.reason === "GRANT_REVOKED", "revoked grant refuses");
step("refused after revoke", { reason: after.reason });

const d = await svc.detail(me, acct.id);
step("account read back", { balance: d.chain.balance, windowSpent: d.chain.windowSpent, grants: d.grants.map((x) => x.status), receipts: d.payments.length });
step("owner withdrawal", { tx: await sign((await svc.draftWithdraw(me, acct.id, d.chain.balance)).xdr) });
expect((await credit.account(acct.contract)).balance === 0n, "account emptied");

writeFileSync("evidence/testnet-credit-service.json", JSON.stringify({
  network: "stellar testnet", ranAt: new Date().toISOString(), contract: acct.contract, wasmSha256: evidence.wasmSha256,
  note: "Owner signs only unsigned XDR returned by the service. Vendors and delegates are fresh testnet keys.",
  steps: log,
}, null, 2) + "\n");
console.log(`\nall checks passed; ${fromRaw(await credit.usdcBalance(me))} USDC back in the owner wallet`);
await store.close();
