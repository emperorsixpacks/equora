/**
 * Shortfall funding on Stellar TESTNET through a running web app (default http://localhost:3000).
 * The plan's case: a 7 USDC expense, 3 spendable above a 1 USDC floor → 4 short. Checks the request
 * waits as needs_funds, the proposal compares routes honestly (only the owner's wallet is usable on
 * testnet), the owner's exact top-up lets the same request pay after a fresh policy check, a declined
 * proposal cancels its request, and the agent proposes funding without moving anything.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash, randomUUID } from "node:crypto";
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
const tag = Math.random().toString(36).slice(2, 6);
let cookie = "";
const log: Record<string, unknown>[] = [];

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

const { nonce, message } = await ok("/api/auth/challenge", { base: evm.address, stellar: owner.publicKey() });
await ok("/api/auth/verify", {
  nonce, baseSignature: await evm.signMessage({ message }),
  stellarSignature: Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64"),
});

const acct = await ok("/api/credit-accounts", { action: "confirm", name: `Shortfall ${tag}`, hash: await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20", floor: "1" })).xdr) });
const base = `/api/credit-accounts/${acct.id}`;
const walletNow = async () => Number((await ok(`${base}/overview`)).walletUsdc);
while ((await walletNow()) < 9) await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "5" })).xdr);
await sign((await ok(`${base}/deposit-drafts`, { amount: "4" })).xdr);
const vendorA = await vendor();
const AGENT = `Ops bot ${tag}`, VENDOR = `Cloud ${tag}`;
const g = await ok(`${base}/grants/drafts`, { label: AGENT, maxPerPayment: "10", periodCap: "20", validDays: 3, recipients: [{ address: vendorA, label: VENDOR }] });
await ok(`${base}/grants/${g.grant}/confirm`, { hash: await sign(g.xdr) });

// 1. The expense: every rule passes, the cash does not.
const req = await ok(`${base}/payments`, { grant: g.grant, recipient: vendorA, amount: "7", memo: "invoice", idempotencyKey: `inv-${tag}-1` });
expect(req.status === "needs_funds", "7 USDC expense waits as needs_funds", { reason: req.reason });

// 2. The proposal: exact shortfall, routes compared, nothing borrowed.
const prop = await ok(`${base}/payments/${req.id}/funding-proposals`, {});
expect(prop.shortfall === "4", "shortfall is 4 USDC (7 due, 3 spendable above the 1 USDC floor)", { shortfall: prop.shortfall });
const ids = prop.routes.map((r: any) => r.id);
expect(["wallet", "xoxno", "base-morpho", "solana-kamino"].every((i) => ids.includes(i)), "proposal compares wallet, XOXNO, Base and Solana", { order: ids });
const wallet = prop.routes.find((r: any) => r.id === "wallet");
expect(wallet.blockers.length === 0 && ids[0] === "wallet", "owner's wallet is the usable route, ranked first");
for (const r of prop.routes.filter((x: any) => x.id !== "wallet")) log.push({ route: r.id, fees: r.fees, apy: r.borrowApy, blockers: r.blockers, source: r.source });
expect(prop.routes.filter((r: any) => r.settlement === "CCTP").every((r: any) => r.blockers.length > 0), "mainnet bridge routes are labelled unusable for a testnet account");
expect((await ok(`${base}/payments/${req.id}/funding-proposals`, {})).id === prop.id, "asking again returns the same open proposal");
const early = await ok(`${base}/payments/${req.id}/execute`, {});
expect(early.status === "needs_funds", "approving before funding still waits; nothing paid");

// 3. The owner funds exactly the shortfall, then the same request pays after a fresh check.
const dep = await ok(`${base}/proposals/${prop.id}/deposit-drafts`, {});
expect(dep.amount === "4", "top-up draft is exactly the shortfall");
const fundTx = await sign(dep.xdr);
const funded = await ok(`${base}/proposals/${prop.id}/funded`, { hash: fundTx });
expect(funded.status === "funded", "proposal funded, verified on chain", { tx: fundTx });
const paid = await ok(`${base}/payments/${req.id}/execute`, {});
expect(paid.status === "confirmed", "the 7 USDC expense paid with the grant key", { tx: paid.txHash });
const after = await ok(`${base}/overview`);
expect(after.chain.balance === "1", "balance back at the protected floor (1 USDC)");

// 4. A declined proposal cancels its request; approving it afterwards pays nothing.
const req2 = await ok(`${base}/payments`, { grant: g.grant, recipient: vendorA, amount: "2", idempotencyKey: `inv-${tag}-2` });
const prop2 = await ok(`${base}/payments/${req2.id}/funding-proposals`, {});
await ok(`${base}/proposals/${prop2.id}/decline`, {});
const late = await ok(`${base}/payments/${req2.id}/execute`, {});
expect(late.status === "cancelled", "declined proposal cancels the request; approving later pays nothing");

// 5. The agent turns a short payment into a proposal for the owner, and moves nothing.
let run: any;
for (let i = 0; !run; i++) {
  const r = await call("/api/agent/runs", { message: `Pay 3 USDC to ${VENDOR} from the ${AGENT} grant for the hosting bill.`, runKey: randomUUID() });
  if (r.status === 200) run = r.data;
  else if (r.status === 429 && i < 4) { console.log("  (rate limited, waiting 30s)"); await new Promise((res) => setTimeout(res, 30_000)); }
  else throw new Error(`agent → ${r.status} ${JSON.stringify(r.data)}`);
}
console.log(`\n> agent: ${run.answer}\n  tools: ${run.tools.map((t: any) => t.tool).join(", ")}\n  cards: ${run.cards.map((c: any) => `${c.type}: ${c.title}`).join(" | ")}`);
const card = run.cards.find((c: any) => c.type === "FUNDING_PROPOSAL");
expect(!!card?.proposalId, "agent produced a funding proposal for the owner", { answer: run.answer });
const still = await ok(`${base}/overview`);
expect(still.chain.balance === "1" && !run.cards.some((c: any) => c.type === "PAID"), "agent moved no money");
await ok(`${base}/proposals/${card.proposalId}/decline`, {});

// Clean up.
const rv = await ok(`${base}/grants/${g.grant}/revoke-drafts`, {});
await ok(`${base}/grants/${g.grant}/revoke-confirm`, { hash: await sign(rv.xdr) });
await sign((await ok(`${base}/withdraw-drafts`, { amount: "1" })).xdr);
writeFileSync("evidence/testnet-shortfall.json", JSON.stringify({
  network: "stellar testnet", ranAt: new Date().toISOString(), contract: acct.contract,
  note: "Owner-funded top-up from the owner's wallet. The bridged loan routes are quotes only here (they are on mainnet; this account is on testnet). XOXNO on testnet is usable and is exercised in testnet-xoxno.json. Nothing was borrowed in this run.",
  steps: log,
}, null, 2) + "\n");
console.log("\nshortfall checks passed");
