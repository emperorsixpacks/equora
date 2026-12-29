"use client";
/**
 * The Stellar wallet behind one small interface. With NEXT_PUBLIC_BRIM_PROJECT_ID set, Brim connects
 * any Stellar wallet (Varial/Freighter, LOBSTR, xBull, Albedo, Rabet, Hana, WalletConnect…); without
 * it, the Varial extension is used directly. Either way the server verifies every signature itself.
 */
import { ConnectProvider, useActiveAccount, useBrim, useConnectModal } from "@usebrim/react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { disconnect, getAddress as varialAddress, isAllowed, isConnected, requestAccess, signMessage as varialSignMessage, signTransaction as varialSignTransaction, WatchWalletChanges } from "@stellar/varial-sdk";

export const STELLAR_MAINNET = "Public Global Stellar Network ; September 2015";
export const STELLAR_TESTNET = "Test SDF Network ; September 2015";
const PUBNET = "stellar:pubnet";
const TESTNET = "stellar:testnet";
/** The network the app's credit accounts live on. The wallet connects and signs there. */
const APP_MAINNET = process.env.NEXT_PUBLIC_STELLAR_NETWORK === "mainnet";
const APP_CHAIN = APP_MAINNET ? PUBNET : TESTNET;
export const APP_PASSPHRASE = APP_MAINNET ? STELLAR_MAINNET : STELLAR_TESTNET;
export const APP_NETWORK_NAME = APP_MAINNET ? "mainnet" : "testnet";

export const BRIM_PROJECT_ID = process.env.NEXT_PUBLIC_BRIM_PROJECT_ID ?? "";
const BRIM_API = process.env.NEXT_PUBLIC_BRIM_API_URL || "https://api-brim.3rike.com";

export type StellarWallet = {
  address: string | null;
  /** The network the wallet reports, when it reports one. */
  passphrase: string | null;
  /** "Brim" or "Varial", for labels. */
  kit: string;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  /** SEP-53 message signature, base64. */
  signMessage: (message: string) => Promise<string>;
  /** Signs a transaction envelope on the given network and returns the signed XDR. */
  signTransaction: (xdr: string, passphrase: string) => Promise<string>;
};

export function StellarWalletProvider({ children }: { children: ReactNode }) {
  if (!BRIM_PROJECT_ID) return <>{children}</>;
  return (
    <ConnectProvider
      options={{ projectId: BRIM_PROJECT_ID, apiUrl: BRIM_API, chains: APP_MAINNET ? [PUBNET, TESTNET] : [TESTNET, PUBNET], walletConnectProjectId: process.env.NEXT_PUBLIC_REOWN_PROJECT_ID || undefined }}
      appearance={{ themeMode: "light", themeVariables: { "--brim-accent": "#0e1030" } } as never}>
      {children}
    </ConnectProvider>
  );
}

function useBrimWallet(): StellarWallet & { failed: boolean; available: boolean } {
  const { client, status } = useBrim();
  const modal = useConnectModal();
  const main = useActiveAccount(PUBNET);
  const test = useActiveAccount(TESTNET);
  const account = APP_MAINNET ? main : test;
  return {
    failed: status === "error",
    available: modal.isAvailable,
    address: account?.address ?? null,
    passphrase: account ? APP_PASSPHRASE : null,
    kit: "Brim",
    connect: async () => modal.open(APP_CHAIN),
    disconnect: async () => { if (client && account) await client.disconnectWallet(account.connectionId); },
    async signMessage(message) {
      if (!client || !account) throw new Error("Connect a Stellar wallet first.");
      const res = await client.signMessage<{ signedMessage: string }>(account, message);
      if (!res?.signedMessage) throw new Error("The Stellar wallet did not sign.");
      return res.signedMessage;
    },
    async signTransaction(xdr, passphrase) {
      const target = passphrase === STELLAR_TESTNET ? test : main;
      if (!client || !target) throw new Error(`Your Stellar wallet is not connected on ${passphrase === STELLAR_TESTNET ? "testnet" : "mainnet"}. Reconnect it from Your wallets.`);
      // Brim checks the wallet returned this exact transaction, signed by this account on this network.
      const res = await client.signTransaction<{ signedTxXdr: string }>(target, xdr);
      if (!res?.signedTxXdr) throw new Error("The Stellar wallet did not sign.");
      return res.signedTxXdr;
    },
  };
}

function useVarialWallet(): StellarWallet {
  const [address, setAddress] = useState<string | null>(null);
  const [passphrase, setPassphrase] = useState<string | null>(null);
  // A wallet that already approved this site reconnects without a prompt.
  useEffect(() => {
    (async () => {
      if (!(await isConnected()).isConnected || !(await isAllowed()).isAllowed) return;
      const { address: a, error } = await varialAddress();
      if (!error && a) setAddress(a);
    })().catch(() => {});
  }, []);
  useEffect(() => {
    if (!address) return;
    const watcher = new WatchWalletChanges(3000);
    watcher.watch(({ address: a, networkPassphrase, error }) => {
      if (error) return;
      setPassphrase(networkPassphrase || null);
      if (a && a !== address) setAddress(a);
    });
    return () => watcher.stop();
  }, [address]);
  const connect = useCallback(async () => {
    if (!(await isConnected()).isConnected) throw new Error("No Stellar wallet found. Install Varial (formerly Freighter) and reload.");
    const { address: a, error } = await requestAccess();
    if (error || !a) throw new Error(error?.message || "The Stellar wallet did not share an address.");
    setAddress(a);
  }, []);
  return {
    address,
    passphrase,
    kit: "Varial",
    connect,
    async disconnect() { await disconnect().catch(() => undefined); setAddress(null); setPassphrase(null); },
    async signMessage(message) {
      const res = await varialSignMessage(message, { address: address ?? undefined });
      if (res.error || !res.signedMessage) throw new Error(res.error?.message || "The Stellar wallet did not sign.");
      return typeof res.signedMessage === "string" ? res.signedMessage : btoa(String.fromCharCode(...new Uint8Array(res.signedMessage)));
    },
    async signTransaction(xdr, networkPassphrase) {
      const res = await varialSignTransaction(xdr, { networkPassphrase, address: address ?? undefined });
      if (res.error || !res.signedTxXdr) throw new Error(res.error?.message || "The Stellar wallet did not sign.");
      return res.signedTxXdr;
    },
  };
}

/**
 * Brim when it is configured and reachable. If Brim's service cannot be loaded, the Varial extension is
 * used directly instead, so the connect button never does nothing.
 */
function useBrimOrVarial(): StellarWallet {
  const brim = useBrimWallet();
  const varial = useVarialWallet();
  const [fallback, setFallback] = useState(false);
  if (fallback || (brim.failed && !brim.address)) return varial;
  const { failed: _f, available, ...wallet } = brim;
  return {
    ...wallet,
    connect: async () => {
      if (available) return wallet.connect();
      // Brim's picker has not loaded: connect Varial directly rather than wait.
      await varial.connect();
      setFallback(true);
    },
  };
}

/** Chosen once at build time, so the hook order never changes between renders. */
export const useStellarWallet: () => StellarWallet = BRIM_PROJECT_ID ? useBrimOrVarial : useVarialWallet;
