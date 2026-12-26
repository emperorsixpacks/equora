"use client";
import { rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { createPublicClient, createWalletClient, custom, getAddress, type Address, type Hex, type EIP1193Provider } from "viem";
import { base, baseSepolia } from "viem/chains";
import { appKit } from "./appkit";

function provider(): EIP1193Provider {
  const p = appKit.getProvider<EIP1193Provider>("eip155");
  if (!p) throw new Error("Connect your Base wallet first.");
  return p;
}

export { STELLAR_MAINNET } from "./stellar-wallet";

export async function signBoth(message: string, evm: Address, signStellar: (message: string) => Promise<string>) {
  const baseSignature = await createWalletClient({ transport: custom(provider()) }).signMessage({ account: evm, message });
  const stellarSignature = await signStellar(message);
  return { baseSignature, stellarSignature };
}

export interface PreparedCall { chainId: number; from: Address; to: Address; data: Hex; expiresAt: number; summary: string }

/** Re-checks account, chain and expiry, simulates, then asks the wallet to sign one call. */
export async function send(call: PreparedCall, onHash: (hash: Hex) => void) {
  const transport = custom(provider());
  const chain = [base, baseSepolia].find((c) => c.id === call.chainId);
  if (!chain) throw new Error("Unexpected chain in the prepared transaction.");
  const wallet = createWalletClient({ chain, transport });
  const client = createPublicClient({ chain, transport });
  if ((await wallet.getChainId()) !== chain.id) await wallet.switchChain({ id: chain.id });
  const [active] = await wallet.getAddresses();
  if (!active || getAddress(active) !== getAddress(call.from)) throw new Error("Switch your wallet back to the verified account.");
  if (Date.now() / 1000 > call.expiresAt) throw new Error("This request expired. Prepare it again.");
  await client.call({ account: call.from, to: call.to, data: call.data });
  const hash = await wallet.sendTransaction({ account: call.from, to: call.to, data: call.data });
  onHash(hash);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("The transaction reverted. Nothing further was sent.");
}

/** Signs with the Stellar wallet. `onHash` runs before broadcast so the hash survives a lost response. */
export async function sendStellar(
  xdr: string, sign: (xdr: string, passphrase: string) => Promise<string>, net: { passphrase: string; stellarRpcUrl: string }, onHash: (hash: string) => Promise<void>,
) {
  const tx = TransactionBuilder.fromXDR(await sign(xdr, net.passphrase), net.passphrase);
  const hash = Array.from(new Uint8Array(tx.hash()), (b) => b.toString(16).padStart(2, "0")).join("");
  await onHash(hash);
  const server = new rpc.Server(net.stellarRpcUrl);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("Stellar rejected the transaction. Nothing moved.");
  const result = await server.pollTransaction(hash, { attempts: 60 });
  if (result.status !== "SUCCESS") throw new Error(`Stellar transaction ${result.status.toLowerCase()}.`);
}
