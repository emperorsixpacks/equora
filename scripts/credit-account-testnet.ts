/**
 * Deploys a fresh Equora credit account on Stellar TESTNET and runs the agent-grant demo with Circle's
 * testnet USDC: two grants, a delegated payment with no owner signature, refusals for a wrong vendor,
 * an over-limit amount and a replayed sequence, the shared account cap, revocation, and owner exit.
 * Needs `pnpm build:credit-account` first. The owner is the throwaway key in .env.testnet; delegates and
 * vendors are fresh testnet keys made here and never reused.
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
const [cloud, research, vendorA, vendorB] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
const log: { step: string; tx?: string; refusedWith?: string }[] = [];

const address = (a: string) => new Address(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
const bytes32 = () => xdr.ScVal.scvBytes(randomBytes(32));
const none = () => xdr.ScVal.scvVoid();
const terms = (per: bigint, cap: bigint, until: bigint, recipients: string[]) => xdr.ScVal.scvMap([
  // Struct fields in the contract's (alphabetical) order. Action bits: direct payments only.
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("actions"), val: nativeToScVal(1, { type: "u32" }) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("lifetime_cap"), val: none() }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("max_per_payment"), val: i128(per) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("period_cap"), val: i128(cap) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("recipients"), val: xdr.ScVal.scvVec(recipients.map(address)) }),
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("valid_until"), val: u64(until) }),
]);

const ERRORS: Record<number, string> = { 9: "STALE_SEQUENCE", 5: "GRANT_REVOKED", 11: "RECIPIENT_NOT_ALLOWED", 12: "PER_PAYMENT_LIMIT", 15: "ACCOUNT_PERIOD_LIMIT", 8: "STALE_POLICY" };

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

for (const k of [cloud, research, vendorA, vendorB]) await friendbot(k);
await send("vendor A trustline", vendorA, Operation.changeTrust({ asset }));
await send("vendor B trustline", vendorB, Operation.changeTrust({ asset }));
await send("buy 6 testnet USDC with XLM", owner, Operation.pathPaymentStrictReceive({
  sendAsset: Asset.native(), sendMax: "40", destination: owner.publicKey(), destAsset: asset, destAmount: "6",
}));

const wasm = readFileSync(WASM);
const wasmHash = createHash("sha256").update(wasm).digest();
await send("upload wasm", owner, Operation.uploadContractWasm({ wasm }));
// Account cap 2.5 USDC per 30 days, owner-protected floor 0.5 USDC.
const created = await send("deploy credit account (owner signs)", owner, Operation.createCustomContract({
  address: new Address(owner.publicKey()), wasmHash,
  constructorArgs: [address(owner.publicKey()), address(usdc), u64(PERIOD), i128(25n * USDC / 10n) /* Some(cap): Soroban encodes Some(v) as v */, i128(USDC / 2n)],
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
const expect = (ok: boolean, what: string) => { if (!ok) throw new Error(`verification failed: ${what}`); };

type Grant = { grant: { revision: number }; next_sequence: bigint; window_spent: bigint };
const grant = async (gid: number) => (await read("get_grant", u32(gid))) as Grant;
const revision = async () => Number(((await read("get_policy")) as { revision: number }).revision);

/** Arguments for the grant's next payment, with current revisions. */
async function payArgs(gid: number, to: string, amount: bigint, sequence?: bigint) {
  const g = await grant(gid);
  const expires = BigInt(Math.floor(Date.now() / 1000) + 600);
  return [u32(gid), u32(Number(g.grant.revision)), u32(await revision()), u64(sequence ?? BigInt(g.next_sequence)), bytes32(), address(to), i128(amount), u64(expires)];
}
async function delegatePays(step: string, delegate: Keypair, gid: number, to: string, amount: bigint) {
  return send(step, delegate, account.call("delegate_pay", ...(await payArgs(gid, to, amount))));
}
/** The network's own simulation must refuse with this contract error. Nothing is submitted. */
async function refused(step: string, code: number, delegate: Keypair, args: xdr.ScVal[]) {
  const sim = await simulate(delegate, "delegate_pay", ...args);
  if (!rpc.Api.isSimulationError(sim) || !sim.error.includes(`Error(Contract, #${code})`))
    throw new Error(`${step}: expected contract error ${code}, got ${rpc.Api.isSimulationError(sim) ? sim.error : "success"}`);
  log.push({ step, refusedWith: ERRORS[code] ?? String(code) });
  console.log(`${step}: refused with ${ERRORS[code] ?? code}`);
}

const deployed = await server.getContractWasmByContractId(accountId);
expect(createHash("sha256").update(deployed).digest().equals(wasmHash), "deployed code matches the local build");
expect((await read("get_owner")) === owner.publicKey() && (await read("get_token")) === usdc, "owner and token");

await send("owner deposits 5 USDC", owner, account.call("deposit", address(owner.publicKey()), i128(5n * USDC), bytes32()));
const now = BigInt(Math.floor(Date.now() / 1000));
const until = now + 7n * 86_400n;
// Cloud Expenses: vendor A, 1 per payment, 2 per 30 days. Research: vendor B, 0.5 per payment, 1 per 30 days.
await send("grant 1: Cloud Expenses", owner, account.call("create_grant", address(cloud.publicKey()), u64(PERIOD), u64(now - 60n), terms(USDC, 2n * USDC, until, [vendorA.publicKey()])));
await send("grant 2: Research Agent", owner, account.call("create_grant", address(research.publicKey()), u64(PERIOD), u64(now - 60n), terms(USDC / 2n, USDC, until, [vendorB.publicKey()])));

await delegatePays("Cloud pays vendor A 1 USDC (no owner signature)", cloud, 1, vendorA.publicKey(), USDC);
expect(BigInt((await grant(1)).window_spent) === USDC, "grant 1 budget used");
await refused("Cloud pays an unapproved recipient", 11, cloud, await payArgs(1, vendorB.publicKey(), USDC / 10n));
await refused("Cloud pays over its per-payment cap", 12, cloud, await payArgs(1, vendorA.publicKey(), 2n * USDC));
await refused("Replay of the first payment's sequence", 9, cloud, await payArgs(1, vendorA.publicKey(), USDC, 1n));
await delegatePays("Cloud pays vendor A 1 USDC more", cloud, 1, vendorA.publicKey(), USDC);
await delegatePays("Research pays vendor B 0.5 USDC", research, 2, vendorB.publicKey(), USDC / 2n);
// 2.5 of the account's 2.5 cap is used, though Research still has 0.5 of its own.
await refused("Research over the shared account cap", 15, research, await payArgs(2, vendorB.publicKey(), USDC / 2n));

await send("owner revokes Cloud Expenses", owner, account.call("revoke_grant", u32(1), u32(1)));
await refused("Cloud pays after revocation", 5, cloud, await payArgs(1, vendorA.publicKey(), USDC / 10n));
await send("owner withdraws the rest", owner, account.call("owner_withdraw", i128(5n * USDC - 25n * USDC / 10n)));
expect(BigInt(await read("get_balance")) === 0n, "account emptied by the owner");

writeFileSync("evidence/testnet-credit-account.json", JSON.stringify({
  observedAt: new Date().toISOString(), network: "stellar-testnet", contract: accountId, wasmSha256: wasmHash.toString("hex"),
  owner: owner.publicKey(), token: usdc, delegates: { cloud: cloud.publicKey(), research: research.publicKey() },
  vendors: { a: vendorA.publicKey(), b: vendorB.publicKey() }, steps: log,
}, null, 2) + "\n");
console.log(`\nCredit account ${accountId} verified. Evidence: evidence/testnet-credit-account.json`);
