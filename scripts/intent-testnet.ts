/**
 * Proves Liquidity Intents on Stellar TESTNET with Circle's testnet USDC, on a fresh credit account:
 * a 5 USDC obligation to one vendor with 2 USDC reserved from cash and 3 missing; the owner deposits
 * the 3 into the intent; the grant's delegate settles it with only its own signature; a replay, an
 * underfunded settle, a withdrawal of reserved cash and a settle after revocation are all refused by
 * the network; a revoked intent is released by a third party and an owner-only intent is cancelled.
 * Needs `pnpm build:credit-account` first. The owner is the throwaway key in .env.testnet; the
 * delegate, vendor and releaser are fresh testnet keys made here and never reused.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Address, Asset, Contract, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { cctp } from "../packages/config/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);

const net = cctp.testnet.stellar;
const server = new rpc.Server(net.rpc);
const asset = new Asset("USDC", net.usdcIssuer);
const usdc = asset.contractId(net.passphrase);
const WASM = "contracts/target/wasm32v1-none/release/credit_account.wasm";
const USDC = 10_000_000n; // native Stellar USDC has 7 decimals
const PERIOD = 30n * 86_400n;

process.loadEnvFile(".env.testnet");
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const [delegate, vendor, stranger] = [Keypair.random(), Keypair.random(), Keypair.random()];
const log: { step: string; tx?: string; refusedWith?: string; check?: string }[] = [];

const address = (a: string) => new Address(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
const bytes32 = (b: Buffer = randomBytes(32)) => xdr.ScVal.scvBytes(b);
const none = () => xdr.ScVal.scvVoid();
const terms = (per: bigint, cap: bigint, until: bigint, recipients: string[]) => xdr.ScVal.scvMap([
  // Grant action bits (every delegate action: pay, open, reserve, settle).
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("actions"), val: nativeToScVal(15, { type: "u32" }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("lifetime_cap"), val: none() }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("max_per_payment"), val: i128(per) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("period_cap"), val: i128(cap) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("recipients"), val: xdr.ScVal.scvVec(recipients.map(address)) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("valid_until"), val: u64(until) }),
]);

const ERRORS: Record<number, string> = { 5: "GRANT_REVOKED", 23: "INTENT_CLOSED", 25: "NOT_FULLY_FUNDED", 27: "INSUFFICIENT_FREE_CASH", 29: "NOT_RELEASABLE", 30: "UNAUTHORIZED" };

async function send(step: string, signer: Keypair, op: xdr.Operation) {
  const tx = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: "1000000", networkPassphrase: net.passphrase })
    .addOperation(op).setTimeout(120).build();
  const ready = /changeTrust|pathPayment/.test(tx.operations[0]!.type) ? tx : await server.prepareTransaction(tx);
  ready.sign(signer);
  const sent = await server.sendTransaction(ready);
  if (sent.status === "ERROR") throw new Error(`${step} rejected: ${JSON.stringify(sent.errorResult)}`);
  const result = await server.pollTransaction(sent.hash, { attempts: 60 });
  if (result.status !== "SUCCESS") throw new Error(`${step} ${result.status}: ${sent.hash}`);
  log.push({ step, tx: sent.hash });
  console.log(`${step}: ${sent.hash}`);
  return result.returnValue;
}

async function friendbot(key: Keypair) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${key.publicKey()}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`friendbot HTTP ${res.status}`);
}

for (const k of [delegate, vendor, stranger]) await friendbot(k);
await send("vendor trustline", vendor, Operation.changeTrust({ asset }));
await send("buy 7 testnet USDC with XLM", owner, Operation.pathPaymentStrictReceive({
  sendAsset: Asset.native(), sendMax: "60", destination: owner.publicKey(), destAsset: asset, destAmount: "7",
}));

const wasm = readFileSync(WASM);
const wasmHash = createHash("sha256").update(wasm).digest();
await send("upload wasm", owner, Operation.uploadContractWasm({ wasm }));
// Account cap 20 USDC per 30 days, owner-protected floor 0.5 USDC.
const created = await send("deploy credit account (owner signs)", owner, Operation.createCustomContract({
  address: new Address(owner.publicKey()), wasmHash,
  constructorArgs: [address(owner.publicKey()), address(usdc), u64(PERIOD), i128(20n * USDC), i128(USDC / 2n)],
}));
const accountId = Address.fromScVal(created!).toString();
const account = new Contract(accountId);

async function simulate(who: Keypair, method: string, ...args: xdr.ScVal[]) {
  const tx = new TransactionBuilder(await server.getAccount(who.publicKey()), { fee: "1000000", networkPassphrase: net.passphrase })
    .addOperation(account.call(method, ...args)).setTimeout(120).build();
  return server.simulateTransaction(tx);
}
async function read(method: string, ...args: xdr.ScVal[]) {
  const sim = await simulate(owner, method, ...args);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${method}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}
function expect(ok: boolean, what: string) {
  if (!ok) throw new Error(`verification failed: ${what}`);
  log.push({ step: "check", check: what });
}
/** The network's own simulation must refuse with this contract error. Nothing is submitted. */
async function refused(step: string, code: number, who: Keypair, method: string, ...args: xdr.ScVal[]) {
  const sim = await simulate(who, method, ...args);
  if (!rpc.Api.isSimulationError(sim) || !sim.error.includes(`Error(Contract, #${code})`))
    throw new Error(`${step}: expected contract error ${code}, got ${rpc.Api.isSimulationError(sim) ? sim.error : "success"}`);
  log.push({ step, refusedWith: ERRORS[code] ?? String(code) });
  console.log(`${step}: refused with ${ERRORS[code] ?? code}`);
}

type IntentView = { blocker: number; intent: { state: unknown; reserved: bigint; target: bigint } };
const intent = async (id: bigint) => (await read("get_intent", u64(id))) as IntentView;
const stateOf = (v: IntentView) => (Array.isArray(v.intent.state) ? v.intent.state[0] : v.intent.state) as string;
const revision = async () => Number(((await read("get_policy")) as { revision: number }).revision);
const usdcBalance = async (who: string) => {
  const tx = new TransactionBuilder(await server.getAccount(owner.publicKey()), { fee: "1000000", networkPassphrase: net.passphrase })
    .addOperation(new Contract(usdc).call("balance", address(who))).setTimeout(120).build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`balance: ${sim.error}`);
  return BigInt(scValToNative(sim.result!.retval));
};

const deployed = await server.getContractWasmByContractId(accountId);
expect(createHash("sha256").update(deployed).digest().equals(wasmHash), "deployed code matches the local build");

const now = BigInt(Math.floor(Date.now() / 1000));
await send("owner deposits 3 USDC of cash", owner, account.call("deposit", address(owner.publicKey()), i128(3n * USDC), bytes32()));
// Vendor Payments: this vendor only, 5 USDC per payment, 10 per 30 days, for a week.
await send("grant 1: Vendor Payments", owner, account.call("create_grant", address(delegate.publicKey()), u64(PERIOD), u64(now - 60n), terms(5n * USDC, 10n * USDC, now + 7n * 86_400n, [vendor.publicKey()])));

// The intent's digest commits to every term the owner approved.
const terms5 = { account: accountId, recipient: vendor.publicKey(), amount: (5n * USDC).toString(), token: usdc, purpose: "invoice INV-2048", expiresAt: (now + 3600n).toString() };
const digest = createHash("sha256").update(JSON.stringify(terms5)).digest();
const opened = await send("owner opens a 5 USDC intent to the vendor under grant 1", owner, account.call("open_intent",
  address(owner.publicKey()), bytes32(digest), address(vendor.publicKey()), i128(5n * USDC), u64(now + 3600n), u32(1), u32(1), u32(await revision())));
const id = BigInt(scValToNative(opened!));
expect(BigInt(await read("intent_by_digest", bytes32(digest))) === id, "digest maps to the intent");

await send("owner reserves 2 USDC of cash for it", owner, account.call("reserve_cash", address(owner.publicKey()), u64(id), i128(2n * USDC), bytes32()));
expect((await intent(id)).blocker === 25, "intent shows 3 USDC missing (NOT_FULLY_FUNDED)");
await refused("delegate settles while 3 USDC is missing", 25, delegate, "settle_intent", address(delegate.publicKey()), u64(id));
await refused("owner withdraws all cash, including the reserved 2", 27, owner, "owner_withdraw", i128(3n * USDC));

await send("owner deposits the missing 3 USDC into the intent", owner, account.call("deposit_for_intent", u64(id), i128(3n * USDC), bytes32()));
const funded = await intent(id);
expect(funded.blocker === 0 && BigInt(funded.intent.reserved) === 5n * USDC, "intent FUNDED: 5 of 5 reserved, nothing blocks settlement");
await refused("a stranger settles the funded intent", 30, stranger, "settle_intent", address(stranger.publicKey()), u64(id));

const before = await usdcBalance(vendor.publicKey());
await send("delegate settles the intent (delegate signs, no owner signature)", delegate, account.call("settle_intent", address(delegate.publicKey()), u64(id)));
expect((await usdcBalance(vendor.publicKey())) - before === 5n * USDC, "vendor received exactly 5 USDC");
expect(stateOf(await intent(id)) === "Settled", "intent is Settled");
await refused("delegate replays the settlement", 23, delegate, "settle_intent", address(delegate.publicKey()), u64(id));

// Revocation: a second, funded intent can no longer settle and anyone may return its cash.
const opened2 = await send("owner opens a 1 USDC intent under grant 1", owner, account.call("open_intent",
  address(owner.publicKey()), bytes32(), address(vendor.publicKey()), i128(USDC), u64(now + 3600n), u32(1), u32(1), u32(await revision())));
const id2 = BigInt(scValToNative(opened2!));
await send("owner reserves 1 USDC for it", owner, account.call("reserve_cash", address(owner.publicKey()), u64(id2), i128(USDC), bytes32()));
await refused("release while the intent can still settle", 29, stranger, "release_intent", u64(id2));
await send("owner revokes grant 1", owner, account.call("revoke_grant", u32(1), u32(1)));
await refused("delegate settles after revocation", 5, delegate, "settle_intent", address(delegate.publicKey()), u64(id2));
await send("a third party releases the revoked intent", stranger, account.call("release_intent", u64(id2)));
expect(stateOf(await intent(id2)) === "Released", "revoked intent Released, its 1 USDC free again");

// Owner-only intent, cancelled by the owner.
const opened3 = await send("owner opens an owner-only 0.5 USDC intent", owner, account.call("open_intent",
  address(owner.publicKey()), bytes32(), address(vendor.publicKey()), i128(USDC / 2n), u64(now + 3600n), none(), u32(0), u32(await revision())));
const id3 = BigInt(scValToNative(opened3!));
await send("owner reserves 0.5 USDC for it", owner, account.call("reserve_cash", address(owner.publicKey()), u64(id3), i128(USDC / 2n), bytes32()));
await send("owner cancels it", owner, account.call("cancel_intent", u64(id3)));
expect(stateOf(await intent(id3)) === "Canceled", "owner-only intent Canceled, reservation returned");

const view = (await read("get_account")) as { reserved: bigint; balance: bigint };
expect(BigInt(view.reserved) === 0n && BigInt(view.balance) === USDC, "nothing reserved; 1 USDC left (3 + 3 - 5)");
await send("owner withdraws the rest", owner, account.call("owner_withdraw", i128(USDC)));
expect(BigInt(await read("get_balance")) === 0n, "account emptied by the owner");

writeFileSync("evidence/testnet-intents.json", JSON.stringify({
  observedAt: new Date().toISOString(), network: "stellar-testnet", contract: accountId, wasmSha256: wasmHash.toString("hex"),
  owner: owner.publicKey(), token: usdc, delegate: delegate.publicKey(), vendor: vendor.publicKey(), releaser: stranger.publicKey(),
  intent: { id: id.toString(), digest: digest.toString("hex"), terms: terms5 }, steps: log,
}, null, 2) + "\n");
console.log(`\nIntents verified on ${accountId}. Evidence: evidence/testnet-intents.json`);
