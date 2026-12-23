"use client";
import { requestAccess, signMessage } from "@stellar/varial-sdk";
import { createPublicClient, createWalletClient, custom, getAddress, type Address, type Hex, type EIP1193Provider } from "viem";
import { base } from "viem/chains";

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
  const wallet = createWalletClient({ chain: base, transport });
  const client = createPublicClient({ chain: base, transport });
  if ((await wallet.getChainId()) !== call.chainId) await wallet.switchChain({ id: base.id });
  const [active] = await wallet.getAddresses();
  if (!active || getAddress(active) !== getAddress(call.from)) throw new Error("Switch your wallet back to the verified account.");
  if (Date.now() / 1000 > call.expiresAt) throw new Error("This request expired. Prepare it again.");
  await client.call({ account: call.from, to: call.to, data: call.data });
  const hash = await wallet.sendTransaction({ account: call.from, to: call.to, data: call.data });
  onHash(hash);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("The transaction reverted. Nothing further was sent.");
}
