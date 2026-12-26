/**
 * Drives the credit-account HTTP API of a running web app (default http://localhost:3000) on Stellar
 * TESTNET, the way the /accounts page does: sign in with both wallets, then draft → owner signs → confirm.
 * The throwaway keys in .env.testnet stand in for the wallets. Also checks that the API refuses
 * unauthenticated and cross-origin requests.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash, randomBytes } from "node:crypto";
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

const hash = await sign((await ok("/api/credit-accounts", { action: "draft", windowCap: "10", floor: "0.5", periodDays: 30 })).xdr);
const acct = await ok("/api/credit-accounts", { action: "confirm", hash, name: "API test" });
expect(!!acct.id, `account ${acct.contract} confirmed`);
const base = `/api/credit-accounts/${acct.id}`;
await sign((await ok(`${base}/deposit-drafts`, { amount: "2" })).xdr);

const vendorA = await vendor();
const draft = await ok(`${base}/grants/drafts`, { label: "API agent", maxPerPayment: "1", periodCap: "1.5", periodDays: 30, validDays: 3, recipients: [{ address: vendorA, label: "Vendor A" }] });
expect(!("sealed_secret" in draft) && !JSON.stringify(draft).includes("\"S"), "grant draft carries no secret");
await ok(`${base}/grants/${draft.grant}/confirm`, { hash: await sign(draft.xdr) });

const pay = (amount: string) => ok(`${base}/payments`, { grant: draft.grant, recipient: vendorA, amount, idempotencyKey: `api-${randomBytes(6).toString("hex")}` });
const paid = await pay("1");
expect(paid.status === "confirmed" || paid.reason === "DELEGATE_PAYMENTS_DISABLED", `payment: ${paid.status} ${paid.reason ?? paid.txHash}`);
const over = await pay("1.1");
expect(over.status === "refused" && over.reason === "PER_PAYMENT_LIMIT", "over-cap refused");

const rv = await ok(`${base}/grants/${draft.grant}/revoke-drafts`, {});
await ok(`${base}/grants/${draft.grant}/revoke-confirm`, { hash: await sign(rv.xdr) });
const after = await pay("0.1");
expect(after.reason === "GRANT_REVOKED", "refused after revoke");

const d = await ok(`${base}/overview`);
expect(!JSON.stringify(d).includes("sealed"), "overview exposes no key material");
await sign((await ok(`${base}/withdraw-drafts`, { amount: d.chain.balance })).xdr);
expect((await ok(`${base}/overview`)).chain.balance === "0", "owner withdrew everything");
console.log("\nAPI checks passed");
