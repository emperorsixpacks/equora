"use client";
import { rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { requestAccess, signMessage, signTransaction } from "@stellar/varial-sdk";
import { createPublicClient, createWalletClient, custom, getAddress, type Address, type Hex, type EIP1193Provider } from "viem";
import { base, baseSepolia } from "viem/chains";

function provider(): EIP1193Provider {
  const p = (window as { ethereum?: EIP1193Provider }).ethereum;
  if (!p) throw new Error("No Base wallet found. Install a browser wallet and reload.");
  return p;
}

export async function connectBase(): Promise<Address> {
  const [account] = await createWalletClient({ transport: custom(provider()) }).requestAddresses();
  if (!account) throw new Error("The wallet shared no account.");
  return getAddress(account);
}

export async function connectStellar(): Promise<string> {
  const { address, error } = await requestAccess();
  if (error || !address) throw new Error(error?.message || "No Stellar wallet found. Install Varial (formerly Freighter).");
  return address;
}

export async function signBoth(message: string, evm: Address, stellar: string) {
  const baseSignature = await createWalletClient({ transport: custom(provider()) }).signMessage({ account: evm, message });
  const res = await signMessage(message, { address: stellar });
  if (res.error || !res.signedMessage) throw new Error(res.error?.message || "The Stellar wallet did not sign.");
  const stellarSignature = typeof res.signedMessage === "string"
    ? res.signedMessage
    : btoa(String.fromCharCode(...new Uint8Array(res.signedMessage)));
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
  xdr: string, address: string, net: { passphrase: string; stellarRpcUrl: string }, onHash: (hash: string) => Promise<void>,
) {
  const signed = await signTransaction(xdr, { networkPassphrase: net.passphrase, address });
  if (signed.error || !signed.signedTxXdr) throw new Error(signed.error?.message || "The Stellar wallet did not sign.");
  const tx = TransactionBuilder.fromXDR(signed.signedTxXdr, net.passphrase);
  const hash = Array.from(new Uint8Array(tx.hash()), (b) => b.toString(16).padStart(2, "0")).join("");
  await onHash(hash);
  const server = new rpc.Server(net.stellarRpcUrl);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("Stellar rejected the transaction. Nothing moved.");
  const result = await server.pollTransaction(hash, { attempts: 60 });
  if (result.status !== "SUCCESS") throw new Error(`Stellar transaction ${result.status.toLowerCase()}.`);
}
