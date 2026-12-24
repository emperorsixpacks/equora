/**
 * Public testnet round trip: Solana devnet -> Stellar testnet -> Solana devnet (plan V2-06).
 * It uses the same transaction builders and message checks as the app, with throwaway testnet keys in
 * .env.testnet. Every signature is saved before it is broadcast, so a re-run resumes instead of burning twice.
 * Usage: pnpm test:bridge-solana
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Keypair, TransactionBuilder, rpc, type Transaction } from "@stellar/stellar-sdk";
import {
  createKeyPairSignerFromBytes, createSolanaRpc, generateKeyPairSigner, getBase58Decoder, getBase58Encoder,
  getBase64EncodedWireTransaction, getSignatureFromTransaction, getTransactionDecoder, lamports, partiallySignTransaction,
  type KeyPairSigner, type Signature,
} from "@solana/kit";
import { createChains } from "../packages/bridge/src/chains";
import { cctp } from "../packages/config/src/index";
import { validate, type Attested, type Direction } from "../packages/workflows/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
const ENV = ".env.testnet";
const STATE = "evidence/solana-testnet-roundtrip.json";
const AMOUNT = 1_000_000n; // 1 USDC
const net = cctp.testnet;

if (!existsSync(ENV)) throw new Error(`${ENV} is missing: run pnpm test:bridge once to create the Stellar key`);
process.loadEnvFile(ENV);
if (!process.env.TESTNET_SOLANA_SECRET) {
  // A throwaway devnet key: 64 bytes (secret + public), base58. Never a mainnet key.
  const { privateKey, publicKey } = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", privateKey));
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
  const secret = getBase58Decoder().decode(new Uint8Array([...pkcs8.slice(-32), ...raw]));
  appendFileSync(ENV, `TESTNET_SOLANA_SECRET=${secret}\n`);
  process.env.TESTNET_SOLANA_SECRET = secret;
  console.log(`Generated a throwaway Solana devnet key in ${ENV}`);
}
const owner = await createKeyPairSignerFromBytes(getBase58Encoder().encode(process.env.TESTNET_SOLANA_SECRET!) as Uint8Array);
const stellarKey = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const G = stellarKey.publicKey();

const chains = createChains("testnet", { solanaRpc: process.env.SOLANA_DEVNET_RPC_URL, stellarRpc: process.env.STELLAR_TESTNET_RPC_URL });
const sol = createSolanaRpc(process.env.SOLANA_DEVNET_RPC_URL || net.solana.rpc);
const server = new rpc.Server(process.env.STELLAR_TESTNET_RPC_URL || net.stellar.rpc);

type Step = "burnSolana" | "mintStellar" | "approveStellar" | "burnStellar" | "mintSolana";
type State = Partial<Record<Step, string>> & { inbound?: Attested; outbound?: Attested; eventAccount?: string };
const state: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => writeFileSync(STATE, JSON.stringify({ ...state, solana: owner.address, stellar: G }, null, 2) + "\n");
const user = (d: Direction, ata?: string) => ({ direction: d, baseAddress: "0x0000000000000000000000000000000000000000" as const, stellarAddress: G, solanaAddress: owner.address as string, solanaTokenAccount: ata ?? null });

/** Signs a prepared transaction with the given keys, saves its signature, then sends it and waits. */
async function solana(step: Step, build: () => Promise<{ transaction: string }>, signers: KeyPairSigner[]) {
  if (!state[step]) {
    const { transaction } = await build();
    const tx = await partiallySignTransaction(signers.map((s) => s.keyPair), getTransactionDecoder().decode(Buffer.from(transaction, "base64")));
    state[step] = getSignatureFromTransaction(tx); save();
    await sol.sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed" }).send();
  }
  for (let i = 0; i < 60; i++) {
    const { value } = await sol.getSignatureStatuses([state[step] as Signature], { searchTransactionHistory: true }).send();
    const s = value[0];
    if (s?.err) throw new Error(`${step} failed on chain: ${state[step]} (inspect before removing it from ${STATE})`);
    if (s && s.confirmationStatus !== "processed") { console.log(`${step}: ${state[step]}`); return; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`${step} not confirmed: ${state[step]}. If it expired, remove it from ${STATE} and re-run.`);
}

async function stellar(step: Step, xdrOf: () => Promise<string>) {
  if (!state[step]) {
    const tx = TransactionBuilder.fromXDR(await xdrOf(), net.stellar.passphrase) as Transaction;
    tx.sign(stellarKey);
    state[step] = Buffer.from(tx.hash()).toString("hex"); save();
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") { delete state[step]; save(); throw new Error(`${step} rejected: ${JSON.stringify(sent.errorResult)}`); }
  }
  const result = await server.pollTransaction(state[step]!, { attempts: 60 });
  if (result.status !== "SUCCESS") throw new Error(`${step} ${result.status}: ${state[step]}`);
  console.log(`${step}: ${state[step]}`);
}

async function attest(d: Direction, hash: string): Promise<Attested> {
  for (let delay = 5_000; ; delay = Math.min(delay * 1.5, 60_000)) {
    const found = await chains.ports.attestations(d, hash).catch(() => []);
    if (found[0]) return found[0];
    console.log("  waiting for the attestation; safe to stop and re-run");
    await new Promise((r) => setTimeout(r, delay));
  }
}

save();
// Funding. Devnet SOL from the public faucet; devnet USDC only from https://faucet.circle.com (captcha).
const account = await chains.solanaUsdcAccount(owner.address);
if (!state.burnSolana) {
  let { value: sol0 } = await sol.getBalance(owner.address).send();
  if (sol0 < 20_000_000n) {
    await sol.requestAirdrop(owner.address, lamports(1_000_000_000n)).send().catch((e: Error) => console.log(`  devnet airdrop refused: ${e.message.split("\n")[0]}`));
    await new Promise((r) => setTimeout(r, 15_000));
    sol0 = (await sol.getBalance(owner.address).send()).value;
  }
  if (sol0 < 20_000_000n || account.balance < AMOUNT) {
    console.log(`\nFund this Solana devnet address, then run again:\n  ${owner.address}
  SOL  (has ${Number(sol0) / 1e9}, needs 0.02): https://faucet.solana.com
  USDC (has ${Number(account.balance) / 1e6}, needs 1): https://faucet.circle.com  (choose Solana Devnet)`);
    process.exit(2);
  }
}

// Solana devnet -> Stellar testnet. The event account is a fresh key that co-signs, as in the browser.
if (!state.burnSolana) {
  const event = await generateKeyPairSigner();
  state.eventAccount = event.address; save();
  await solana("burnSolana", () => chains.solanaBurnTx(owner.address, event.address, AMOUNT, G), [owner, event]);
} else await solana("burnSolana", async () => { throw new Error("unreachable"); }, []);
state.inbound ??= await attest("sol_to_stellar", state.burnSolana!); save();
const inbound = validate(user("sol_to_stellar"), state.inbound.message, chains.route);
console.log(`  attested ${inbound.amount} (fee ${inbound.feeExecuted}) to ${G}`);
await stellar("mintStellar", () => chains.stellarMintTx(G, state.inbound!));
if (!(await chains.ports.isMinted("sol_to_stellar", inbound.nonce))) throw new Error("Stellar does not show the nonce as used");

// Stellar testnet -> Solana devnet, into the owner's own USDC token account.
const back = inbound.amount - inbound.feeExecuted;
if (!state.burnStellar) await stellar("approveStellar", () => chains.stellarBurnToSolanaTx("approve", G, back, owner.address));
await stellar("burnStellar", () => chains.stellarBurnToSolanaTx("burn", G, back, owner.address));
state.outbound ??= await attest("stellar_to_sol", state.burnStellar!); save();
const outbound = validate(user("stellar_to_sol", account.address), state.outbound.message, chains.route);
await solana("mintSolana", () => chains.solanaMintTx(owner.address, state.outbound!), [owner]);
if (!(await chains.ports.isMinted("stellar_to_sol", outbound.nonce))) throw new Error("Solana does not show the nonce as used");
console.log(`\nRound trip complete: ${outbound.amount} back in ${account.address}. Evidence: ${STATE}`);
