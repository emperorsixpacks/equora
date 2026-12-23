/**
 * Deploys a fresh spending vault on Stellar TESTNET and exercises it with Circle's testnet USDC.
 * Needs `pnpm build:contract` first. Uses the throwaway owner key in .env.testnet.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { Address, Asset, Contract, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { cctp } from "../packages/config/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000); // slow links exceed Node's 250ms default

const net = cctp.testnet.stellar;
const server = new rpc.Server(net.rpc);
const asset = new Asset("USDC", net.usdcIssuer);
const usdc = asset.contractId(net.passphrase);
const WASM = "contracts/target/wasm32v1-none/release/spending_vault.wasm";
const USDC = 10_000_000n;

process.loadEnvFile(".env.testnet");
const owner = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const delegate = Keypair.random();
const shop = Keypair.random();
const log: { step: string; tx?: string; refusedWith?: number }[] = [];

async function send(step: string, signer: Keypair, op: xdr.Operation) {
  const tx = new TransactionBuilder(await server.getAccount(signer.publicKey()), { fee: "1000000", networkPassphrase: net.passphrase })
    .addOperation(op).setTimeout(120).build();
  // Classic operations are not simulated; contract operations must be.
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

const address = (a: string) => new Address(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });

async function friendbot(key: Keypair) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${key.publicKey()}`, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`friendbot HTTP ${res.status}`);
}

await friendbot(delegate);
await friendbot(shop);
await send("recipient trustline", shop, Operation.changeTrust({ asset }));
await send("buy 5 testnet USDC with XLM", owner, Operation.pathPaymentStrictReceive({
  sendAsset: Asset.native(), sendMax: "20", destination: owner.publicKey(), destAsset: asset, destAmount: "5",
}));

const wasm = readFileSync(WASM);
const wasmHash = createHash("sha256").update(wasm).digest();
await send("upload wasm", owner, Operation.uploadContractWasm({ wasm }));
const created = await send("deploy vault", owner, Operation.createCustomContract({
  address: new Address(owner.publicKey()), wasmHash, constructorArgs: [address(owner.publicKey()), address(usdc)],
}));
const vaultId = Address.fromScVal(created!).toString();
const vault = new Contract(vaultId);

async function simulate(method: string, ...args: xdr.ScVal[]) {
  const tx = new TransactionBuilder(await server.getAccount(delegate.publicKey()), { fee: "1000000", networkPassphrase: net.passphrase })
    .addOperation(vault.call(method, ...args)).setTimeout(120).build();
  return server.simulateTransaction(tx);
}
async function read(method: string) {
  const sim = await simulate(method);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${method}: ${sim.error}`);
  return scValToNative(sim.result!.retval);
}
/** The network's simulation must reject with exactly this contract error. Nothing is submitted. */
async function refused(step: string, code: number, to: string, amount: bigint) {
  const sim = await simulate("delegate_pay", address(to), i128(amount));
  if (!rpc.Api.isSimulationError(sim) || !sim.error.includes(`Error(Contract, #${code})`))
    throw new Error(`${step}: expected contract error ${code}, got ${rpc.Api.isSimulationError(sim) ? sim.error : "success"}`);
  log.push({ step, refusedWith: code });
  console.log(`${step}: refused with contract error #${code}`);
}
const expect = (ok: boolean, what: string) => { if (!ok) throw new Error(`verification failed: ${what}`); };

const deployed = await server.getContractWasmByContractId(vaultId);
expect(createHash("sha256").update(deployed).digest().equals(wasmHash), "deployed code matches the local build");
expect((await read("get_owner")) === owner.publicKey() && (await read("get_token")) === usdc, "owner and token");
expect((await read("get_balance")) === 0n, "starts empty");

await send("deposit 4 USDC", owner, vault.call("deposit", i128(4n * USDC)));
const expires = BigInt(Math.floor(Date.now() / 1000) + 86_400);
await send("set policy (1 per payment, 1.5 per hour)", owner, vault.call(
  "set_policy", address(delegate.publicKey()), i128(USDC), i128((3n * USDC) / 2n), u64(3600n), u64(expires),
  xdr.ScVal.scvVec([address(shop.publicKey())]),
));
await send("delegate pays 1 USDC", delegate, vault.call("delegate_pay", address(shop.publicKey()), i128(USDC)));
await refused("over the per-payment limit", 7, shop.publicKey(), 2n * USDC);
await refused("over the hourly limit", 8, shop.publicKey(), USDC);
await refused("recipient not on the list", 6, owner.publicKey(), USDC / 10n);
await send("owner revokes", owner, vault.call("revoke_policy"));
await refused("after revocation", 3, shop.publicKey(), USDC / 10n);
await send("owner withdraws 3 USDC", owner, vault.call("owner_withdraw", i128(3n * USDC)));
expect((await read("get_balance")) === 0n, "vault emptied");

writeFileSync("evidence/testnet-vault.json", JSON.stringify({
  observedAt: new Date().toISOString(), network: "stellar-testnet", vault: vaultId, wasmSha256: wasmHash.toString("hex"),
  owner: owner.publicKey(), token: usdc, delegate: delegate.publicKey(), recipient: shop.publicKey(), steps: log,
}, null, 2) + "\n");
console.log(`\nVault ${vaultId} verified. Evidence: evidence/testnet-vault.json`);
