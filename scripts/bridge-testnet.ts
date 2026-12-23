/**
 * Public testnet round trip: Base Sepolia -> Stellar testnet -> Base Sepolia.
 * Testnet only by construction. Re-running resumes; a saved burn hash is never burned again.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Asset, Contract, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, xdr, type Transaction } from "@stellar/stellar-sdk";
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, pad, parseAbi, zeroHash } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cctp } from "../packages/config/src/index";
import { assertIntent, contractIdBytes32, decodeBurnMessage, decodeForwardHook, encodeForwardHook, toStellarUnits } from "../packages/bridge/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000); // slow links exceed Node's 250ms default

const net = cctp.testnet;
const AMOUNT = 1_000_000n; // 1 USDC, CCTP units
const STANDARD = 2000;
const ENV = ".env.testnet";
const STATE = "evidence/testnet-roundtrip.json";

if (!existsSync(ENV)) {
  writeFileSync(ENV, `TESTNET_EVM_KEY=${generatePrivateKey()}\nTESTNET_STELLAR_SECRET=${Keypair.random().secret()}\n`, { mode: 0o600 });
  console.log(`Generated throwaway testnet keys in ${ENV}`);
}
process.loadEnvFile(ENV);
const account = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);
const keypair = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const G = keypair.publicKey();

type State = Partial<Record<"approve" | "burnBase" | "mintStellar" | "trustline" | "approveStellar" | "burnStellar" | "mintBase", string>>
  & { inbound?: Attested; outbound?: Attested };
type Attested = { message: `0x${string}`; attestation: `0x${string}`; nonce: string };
const state: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify({ ...state, base: account.address, stellar: G }, null, 2) + "\n");

const transport = http(process.env.BASE_SEPOLIA_RPC_URL ?? net.base.rpc, { retryCount: 5, retryDelay: 1000 });
const base = createPublicClient({ chain: baseSepolia, transport });
const wallet = createWalletClient({ chain: baseSepolia, transport, account });
const server = new rpc.Server(process.env.STELLAR_TESTNET_RPC_URL ?? net.stellar.rpc);
const passphrase = net.stellar.passphrase;
const usdcSac = new Asset("USDC", net.stellar.usdcIssuer).contractId(passphrase);
const abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
  "function receiveMessage(bytes,bytes) returns (bool)",
]);

/** Persist the hash as soon as it is known, then wait. */
async function evm(step: "approve" | "burnBase" | "mintBase", send: () => Promise<`0x${string}`>) {
  if (!state[step]) { state[step] = await send(); save(); }
  const receipt = await base.waitForTransactionReceipt({ hash: state[step] as `0x${string}`, timeout: 300_000 });
  if (receipt.status !== "success") throw new Error(`${step} reverted: ${state[step]}`);
  console.log(`${step}: ${state[step]}`);
}

async function stellar(step: "trustline" | "mintStellar" | "approveStellar" | "burnStellar", op: xdr.Operation) {
  if (!state[step]) {
    const built = new TransactionBuilder(await server.getAccount(G), { fee: "1000000", networkPassphrase: passphrase })
      .addOperation(op).setTimeout(120).build();
    const tx: Transaction = step === "trustline" ? built : await server.prepareTransaction(built) as Transaction;
    tx.sign(keypair);
    state[step] = Buffer.from(tx.hash()).toString("hex"); save();
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") { delete state[step]; save(); throw new Error(`${step} rejected: ${JSON.stringify(sent.errorResult)}`); }
  }
  const result = await server.pollTransaction(state[step]!, { attempts: 60 });
  if (result.status !== "SUCCESS") throw new Error(`${step} ${result.status}: ${state[step]} (inspect before removing it from ${STATE})`);
  console.log(`${step}: ${state[step]}`);
}

async function attest(domain: number, hash: string): Promise<Attested> {
  for (let delay = 5_000; ; delay = Math.min(delay * 1.5, 60_000)) {
    const res = await fetch(`${net.iris}/v2/messages/${domain}?transactionHash=${hash}`, { signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
    const msg = res?.ok ? ((await res.json()) as any).messages?.[0] : undefined;
    if (msg?.status === "complete" && msg.attestation?.startsWith("0x")) return { message: msg.message, attestation: msg.attestation, nonce: msg.eventNonce };
    console.log(`  waiting for attestation (${msg?.status ?? res?.status ?? "no response"}); safe to stop and re-run`);
    await new Promise((r) => setTimeout(r, delay));
  }
}

const addr = (a: string) => nativeToScVal(a, { type: "address" });
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex.replace(/^0x/, ""), "hex"));
const forwarder = contractIdBytes32(net.stellar.forwarder);

// Funding: XLM is automatic; Base Sepolia ETH and USDC come from captcha-gated faucets.
save();
if (!state.trustline) {
  const funded = await fetch(`https://friendbot.stellar.org?addr=${G}`, { signal: AbortSignal.timeout(30_000) });
  if (!funded.ok && funded.status !== 400) throw new Error(`friendbot HTTP ${funded.status}`); // 400: already funded
  await stellar("trustline", Operation.changeTrust({ asset: new Asset("USDC", net.stellar.usdcIssuer) }));
}
if (!state.burnBase) {
  const eth = await base.getBalance({ address: account.address });
  const usdc = await base.readContract({ address: net.base.usdc, abi, functionName: "balanceOf", args: [account.address] });
  if (eth === 0n || usdc < AMOUNT) {
    console.log(`\nFund this Base Sepolia address, then run again:\n  ${account.address}
  ETH  (has ${formatEther(eth)}): https://docs.base.org/base-chain/network-information/network-faucets
  USDC (has ${formatUnits(usdc, 6)}, needs 1): https://faucet.circle.com`);
    process.exit(2);
  }
}

// Base Sepolia -> Stellar testnet
if (!state.burnBase) await evm("approve", () => wallet.writeContract({ address: net.base.usdc, abi, functionName: "approve", args: [net.base.tokenMessenger, AMOUNT] }));
await evm("burnBase", async () => {
  const { request } = await base.simulateContract({
    account, address: net.base.tokenMessenger, abi, functionName: "depositForBurnWithHook",
    args: [AMOUNT, net.stellar.domain, forwarder, net.base.usdc, forwarder, 0n, STANDARD, encodeForwardHook(G)],
  });
  return wallet.writeContract(request);
});
state.inbound ??= await attest(net.base.domain, state.burnBase!); save();
const inbound = decodeBurnMessage(state.inbound.message);
assertIntent(inbound, {
  sourceDomain: net.base.domain, destinationDomain: net.stellar.domain,
  sender: pad(net.base.tokenMessenger), recipient: contractIdBytes32(net.stellar.tokenMessengerMinter),
  burnToken: pad(net.base.usdc), mintRecipient: forwarder, destinationCaller: forwarder, amount: AMOUNT,
});
if (decodeForwardHook(inbound.hookData) !== G) throw new Error("attested hook recipient is not ours");
await stellar("mintStellar", new Contract(net.stellar.forwarder).call("mint_and_forward", bytes(state.inbound.message), bytes(state.inbound.attestation)));

// Stellar testnet -> Base Sepolia
const units = toStellarUnits(AMOUNT - inbound.feeExecuted);
if (!state.burnStellar) {
  const { sequence } = await server.getLatestLedger();
  delete state.approveStellar;
  await stellar("approveStellar", new Contract(usdcSac).call("approve", addr(G), addr(net.stellar.tokenMessengerMinter), i128(units), u32(sequence + 10_000)));
}
await stellar("burnStellar", new Contract(net.stellar.tokenMessengerMinter).call(
  "deposit_for_burn", addr(G), i128(units), u32(net.base.domain), bytes(pad(account.address)), addr(usdcSac), bytes(zeroHash), i128(0n), u32(STANDARD),
));
state.outbound ??= await attest(net.stellar.domain, state.burnStellar!); save();
assertIntent(decodeBurnMessage(state.outbound.message), {
  sourceDomain: net.stellar.domain, destinationDomain: net.base.domain,
  recipient: pad(net.base.tokenMessenger), mintRecipient: pad(account.address), amount: units / 10n,
});
await evm("mintBase", async () => {
  const { request } = await base.simulateContract({
    account, address: net.base.messageTransmitter, abi, functionName: "receiveMessage",
    args: [state.outbound!.message, state.outbound!.attestation],
  });
  return wallet.writeContract(request);
});
console.log(`\nRound trip complete. Evidence: ${STATE}`);
