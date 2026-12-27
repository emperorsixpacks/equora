/**
 * XOXNO native Stellar borrowing on TESTNET through a running web app (default http://localhost:3000).
 * A payment is short; the funding proposal's XOXNO route is quoted from chain state and usable on
 * testnet (same network as the account, no bridge). The owner supplies XLM, borrows the shortfall in
 * USDC to their own wallet, tops up the account, and the payment pays. Then the owner repays in full
 * and withdraws everything. Refusals are checked too: over Equora's 35% cap, someone else's XOXNO
 * account, and withdrawing all collateral while debt is open. Every transaction is signed here with
 * the owner's throwaway testnet key, standing in for the wallet; the server signs none of them.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash } from "node:crypto";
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
const xo = (body: unknown) => ok("/api/xoxno", body);

const { nonce, message } = await ok("/api/auth/challenge", { base: evm.address, stellar: owner.publicKey() });
await ok("/api/auth/verify", {
  nonce, baseSignature: await evm.signMessage({ message }),
  stellarSignature: Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64"),
});

// 0. XOXNO as its controller reports it, with the deployment checked against the chain.
const view = await ok("/api/xoxno");
expect(view.network === "testnet" && view.market.blockers.length === 0, "XOXNO testnet market read on chain: XLM collateral and USDC borrowing open, prices fresh", {
  controller: view.market.controller, pool: view.market.pool, ledger: view.market.ledger,
  xlmLtvBps: view.market.xlmConfig.ltvBps, xlmLiquidationBps: view.market.xlmConfig.liquidationBps, xlmPriceWad: view.market.xlmPrice.priceWad,
  minCollateralUsdWad: view.market.minCollateralUsdWad, borrowApy: view.market.indexer.borrowApy,
});
const before = view.accounts.map((a: any) => a.id);

// 1. A short payment: 6 USDC due, 2 spendable above a 1 USDC floor → 4 short.
const acct = await ok("/api/credit-accounts", { action: "confirm", name: `XOXNO ${tag}`, hash: await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "20", floor: "1" })).xdr) });
const base = `/api/credit-accounts/${acct.id}`;
const walletNow = async () => Number((await ok(`${base}/overview`)).walletUsdc);
while ((await walletNow()) < 4) await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "5" })).xdr);
await sign((await ok(`${base}/deposit-drafts`, { amount: "3" })).xdr);
const vendorA = await vendor();
const g = await ok(`${base}/grants/drafts`, { label: `Ops bot ${tag}`, maxPerPayment: "10", periodCap: "20", validDays: 3, recipients: [{ address: vendorA, label: `Cloud ${tag}` }] });
await ok(`${base}/grants/${g.grant}/confirm`, { hash: await sign(g.xdr) });
const req = await ok(`${base}/payments`, { grant: g.grant, recipient: vendorA, amount: "6", memo: "invoice", idempotencyKey: `xoxno-${tag}` });
expect(req.status === "needs_funds", "6 USDC expense waits as needs_funds");

// 2. The proposal's XOXNO route: on-chain quote, usable on testnet, nothing borrowed yet.
const prop = await ok(`${base}/payments/${req.id}/funding-proposals`, {});
expect(prop.shortfall === "4", "shortfall is 4 USDC");
const route = prop.routes.find((r: any) => r.id === "xoxno");
expect(route && route.inApp && route.blockers.length === 0 && route.network === "Stellar testnet", "XOXNO route is usable in app on testnet, no bridge", { steps: route?.steps, risks: route?.risks, source: route?.source, blockers: route?.blockers });

// 3. Refusals before any debt.
const quote = await xo({ action: "quote", borrow: "4" });
const supplyXlm = (Number(quote.xlmNeeded) / 1e7 + 1).toFixed(7);
expect(BigInt(quote.xlmNeeded) > 0n && quote.blockers.length > 0, "borrowing with no collateral is refused by the quote", { xlmNeeded: quote.xlmNeeded, blockers: quote.blockers });
const ok4 = await xo({ action: "quote", borrow: "4", supply: supplyXlm });
expect(ok4.blockers.length === 0 && ok4.projected.ltvBps <= 3500, "with the quoted XLM the borrow fits Equora's 35% cap", { supplyXlm, ltvBps: ok4.projected.ltvBps, healthWad: ok4.projected.healthWad, liquidationPriceWad: ok4.projected.liquidationPriceWad });
const other = await call("/api/xoxno", { action: "repay", account: "1", amount: "1" });
expect(other.status === 422 && other.data.code === "NOT_OWNER", "someone else's XOXNO account is refused", { code: other.data.code });

// 4. Supply XLM (opens a Blue Chip account), then borrow the shortfall to the owner's wallet.
const sup = await xo({ action: "supply", amount: supplyXlm });
const s1 = await xo({ action: "confirm", hash: await sign(sup.xdr, "supply") });
const mine = s1.accounts.find((a: any) => !before.includes(a.id));
expect(!!mine && BigInt(mine.collateralXlm) > 0n && mine.debtUsdc === "0", "XLM supplied; a new XOXNO account is found through the owner's position NFT", { account: mine?.id, collateralXlm: mine?.collateralXlm });
const over = await call("/api/xoxno", { action: "borrow", account: mine.id, amount: "40" });
expect(over.status === 422 && over.data.code === "QUOTE_BLOCKED", "borrowing 40 USDC on that collateral is refused (Equora's 35% cap)", { error: over.data.error });
const walletBefore = await walletNow();
const bor = await xo({ action: "borrow", account: mine.id, amount: "4" });
const b1 = await xo({ action: "confirm", hash: await sign(bor.xdr, "borrow") });
const debt = b1.accounts.find((a: any) => a.id === mine.id);
expect(BigInt(debt.debtUsdc) >= 40_000_000n && Math.abs((await walletNow()) - walletBefore - 4) < 1e-6, "borrowed 4 USDC to the owner's own wallet", { debtUsdc: debt.debtUsdc, healthWad: debt.healthWad });
const early = await call("/api/xoxno", { action: "withdraw", account: mine.id, amount: "all" });
expect(early.status === 422 && early.data.code === "DEBT_OUTSTANDING", "withdrawing all collateral with debt open is refused");

// 5. Top up exactly the shortfall; the same payment now pays after a fresh check.
const dep = await ok(`${base}/proposals/${prop.id}/deposit-drafts`, {});
const funded = await ok(`${base}/proposals/${prop.id}/funded`, { hash: await sign(dep.xdr, "deposit") });
expect(funded.status === "funded", "proposal funded with the borrowed USDC, verified on chain");
const paid = await ok(`${base}/payments/${req.id}/execute`, {});
expect(paid.status === "confirmed", "the 6 USDC expense paid", { tx: paid.txHash });
txs.payment = paid.txHash;

// 6. Recovery: repay in full, then withdraw all XLM. Neither is ever gated.
while ((await walletNow()) < 4.1) await sign((await ok("/api/credit-accounts", { action: "test-usdc", amount: "2" })).xdr);
const rep = await xo({ action: "repay", account: mine.id, amount: "full" });
const r1 = await xo({ action: "confirm", hash: await sign(rep.xdr, "repay") });
expect(r1.accounts.find((a: any) => a.id === mine.id)?.debtUsdc === "0", "repaid in full; debt is zero on chain");
const wd = await xo({ action: "withdraw", account: mine.id, amount: "all" });
const w1 = await xo({ action: "confirm", hash: await sign(wd.xdr, "withdraw") });
expect(!w1.accounts.some((a: any) => a.id === mine.id && BigInt(a.collateralXlm) > 0n), "all XLM withdrawn; nothing left at XOXNO");

// Clean up the credit account.
const rv = await ok(`${base}/grants/${g.grant}/revoke-drafts`, {});
await ok(`${base}/grants/${g.grant}/revoke-confirm`, { hash: await sign(rv.xdr) });
await sign((await ok(`${base}/withdraw-drafts`, { amount: "1" })).xdr);

writeFileSync("evidence/testnet-xoxno.json", JSON.stringify({
  network: "stellar testnet", ranAt: new Date().toISOString(), creditAccount: acct.contract, xoxnoAccount: mine.id,
  deployment: { controller: view.market.controller, pool: view.market.pool, xlm: view.market.xlm, usdc: view.market.usdc },
  note: "XOXNO's testnet market borrows Circle testnet USDC, the asset the credit account holds, so the loan funds the payment with no bridge. Every transaction was built unsigned by the app and signed by the owner's throwaway testnet key.",
  transactions: txs, steps: log,
}, null, 2) + "\n");
console.log("\nxoxno checks passed");
