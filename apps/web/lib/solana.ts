/**
 * Solana wallets through Wallet Standard (Phantom, Solflare, Backpack and others announce themselves).
 * Chosen over Reown's Solana adapter because Kamino's SDK builds @solana/kit transactions, and Wallet
 * Standard signs raw transaction bytes without a conversion step. No key ever leaves the wallet.
 */
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, StandardDisconnect, StandardEvents, type StandardConnectFeature, type StandardDisconnectFeature, type StandardEventsFeature } from "@wallet-standard/features";
import { SolanaSignMessage, SolanaSignTransaction, type SolanaSignMessageFeature } from "@solana/wallet-standard-features";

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
