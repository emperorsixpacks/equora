/**
 * Solana wallets through Wallet Standard (Phantom, Solflare, Backpack and others announce themselves).
 * Chosen over Reown's Solana adapter because Kamino's SDK builds @solana/kit transactions, and Wallet
 * Standard signs raw transaction bytes without a conversion step. No key ever leaves the wallet.
 */
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature } from "@wallet-standard/features";
import { SolanaSignAndSendTransaction, SolanaSignMessage, SolanaSignTransaction, type SolanaSignAndSendTransactionFeature, type SolanaSignMessageFeature, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import { generateKeyPairSigner, getBase58Decoder, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, type KeyPairSigner } from "@solana/kit";

export const SOLANA_MAINNET = "solana:mainnet";
const REMEMBER = "equora.solanaWallet";

export interface SolanaWalletInfo { name: string; icon: string }

/** Wallets that can connect on mainnet and sign both messages and transactions. */
function usable(w: Wallet) {
  return w.chains.includes(SOLANA_MAINNET)
    && StandardConnect in w.features && SolanaSignMessage in w.features && SolanaSignTransaction in w.features;
}

export function listSolanaWallets(): Wallet[] {
  if (typeof window === "undefined") return [];
  return getWallets().get().filter(usable);
}

/** Calls back whenever a wallet registers or unregisters; returns the unsubscribe. */
export function onSolanaWallets(fn: () => void) {
  if (typeof window === "undefined") return () => {};
  const api = getWallets();
  const a = api.on("register", fn);
  const b = api.on("unregister", fn);
  return () => { a(); b(); };
}

const find = (name: string) => listSolanaWallets().find((w) => w.name === name);
const mainnetAccount = (accounts: readonly WalletAccount[]) => accounts.find((a) => a.chains.includes(SOLANA_MAINNET)) ?? accounts[0] ?? null;

export async function connectSolana(name: string): Promise<{ address: string; wallet: SolanaWalletInfo }> {
  const w = find(name);
  if (!w) throw new Error(`${name} is not available in this browser.`);
  const { accounts } = await (w.features[StandardConnect] as StandardConnectFeature[typeof StandardConnect]).connect();
  const account = mainnetAccount(accounts);
  if (!account) throw new Error("The wallet shared no Solana account.");
  localStorage.setItem(REMEMBER, w.name);
  return { address: account.address, wallet: { name: w.name, icon: w.icon } };
}

/** Reconnects the last wallet without a pop-up, if it still trusts this site. */
export async function restoreSolana(): Promise<{ address: string; wallet: SolanaWalletInfo } | null> {
  const name = typeof localStorage === "undefined" ? null : localStorage.getItem(REMEMBER);
  const w = name ? find(name) : undefined;
  if (!w) return null;
  try {
    const { accounts } = await (w.features[StandardConnect] as StandardConnectFeature[typeof StandardConnect]).connect({ silent: true });
    const account = mainnetAccount(accounts);
    return account ? { address: account.address, wallet: { name: w.name, icon: w.icon } } : null;
  } catch { return null; }
}

export async function disconnectSolana(name: string | undefined) {
  localStorage.removeItem(REMEMBER);
  const w = name ? find(name) : undefined;
  if (w && StandardDisconnect in w.features) await (w.features[StandardDisconnect] as StandardDisconnectFeature[typeof StandardDisconnect]).disconnect().catch(() => {});
}

/** Follows account switches inside the wallet. */
export function watchSolana(name: string, onAccount: (address: string | null) => void) {
  const w = find(name);
  if (!w || !(StandardEvents in w.features)) return () => {};
  return (w.features[StandardEvents] as StandardEventsFeature[typeof StandardEvents]).on("change", ({ accounts }) => {
    if (accounts) onAccount(mainnetAccount(accounts)?.address ?? null);
  });
}

/** Asks the wallet to sign a plain-text message. Returns the 64-byte Ed25519 signature. */
export async function signSolanaMessage(name: string, address: string, message: string): Promise<Uint8Array> {
  const w = find(name);
  if (!w) throw new Error(`${name} is not available in this browser.`);
  const account = w.accounts.find((a) => a.address === address);
  if (!account) throw new Error("Switch your Solana wallet back to the connected account.");
  const [out] = await (w.features[SolanaSignMessage] as SolanaSignMessageFeature[typeof SolanaSignMessage]).signMessage({ account, message: new TextEncoder().encode(message) });
  if (!out) throw new Error("The Solana wallet did not sign.");
  // A wallet may sign a modified message; the server checks against the exact text it issued, so this is only a fast fail.
  if (new TextDecoder().decode(out.signedMessage) !== message) throw new Error("The wallet signed a different message.");
  return out.signature;
}

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

/**
 * Has the wallet sign a transaction Equora prepared, and get it broadcast. The wallet shows the user
 * what it does first. Prefers the wallet's own send; otherwise signs only and the server relays the exact
 * prepared bytes. Returns the transaction signature (base58).
 */
export async function signAndSendSolana(name: string, address: string, wireBase64: string, opts: { chain?: string; coSigners?: KeyPairSigner[] } = {}): Promise<string> {
  const w = find(name);
  if (!w) throw new Error(`${name} is not available in this browser.`);
  const account = w.accounts.find((a) => a.address === address);
  if (!account) throw new Error("Switch your Solana wallet back to the linked account.");
  const chain = opts.chain ?? SOLANA_MAINNET;
  let transaction = fromB64(wireBase64);
  // Keys this browser just generated (a CCTP event account) sign first; the wallet adds the owner's signature.
  if (opts.coSigners?.length) {
    const signed = await partiallySignTransaction(opts.coSigners.map((s) => s.keyPair), getTransactionDecoder().decode(transaction));
    transaction = new Uint8Array(getTransactionEncoder().encode(signed));
  }
  if (SolanaSignAndSendTransaction in w.features) {
    const [out] = await (w.features[SolanaSignAndSendTransaction] as SolanaSignAndSendTransactionFeature[typeof SolanaSignAndSendTransaction])
      .signAndSendTransaction({ account, chain: chain as typeof SOLANA_MAINNET, transaction, options: { preflightCommitment: "confirmed" } });
    if (!out) throw new Error("The Solana wallet did not sign.");
    return getBase58Decoder().decode(out.signature);
  }
  const [out] = await (w.features[SolanaSignTransaction] as SolanaSignTransactionFeature[typeof SolanaSignTransaction])
    .signTransaction({ account, chain: chain as typeof SOLANA_MAINNET, transaction });
  if (!out) throw new Error("The Solana wallet did not sign.");
  const res = await fetch("/api/solana/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ transaction: toB64(out.signedTransaction), cluster: chain === SOLANA_MAINNET ? "mainnet" : "devnet" }) });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? "Sending failed.");
  return body.signature as string;
}

/** Polls until the signature is confirmed or fails, for up to about 90 seconds. */
/** A fresh key for a CCTP event account. It lives only in this page and holds no funds. */
export const newEventAccount = () => generateKeyPairSigner();

export async function waitForSolana(signature: string, onStatus?: (s: string) => void, cluster: "mainnet" | "devnet" = "mainnet"): Promise<"confirmed" | "finalized"> {
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = await fetch(`/api/solana/status?sig=${encodeURIComponent(signature)}${cluster === "devnet" ? "&cluster=devnet" : ""}`).then((r) => r.json()).catch(() => null);
    if (!res) continue;
    if (res.status === "failed") throw new Error(`The transaction failed on chain: ${res.error}`);
    if (res.status === "confirmed" || res.status === "finalized") return res.status;
    onStatus?.(res.status);
  }
  throw new Error("Not confirmed yet. Check the explorer link; it may still land, or it expired.");
}
