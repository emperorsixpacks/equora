"use client";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import { useBaseAccount } from "./use-base-account";
import { connectSolana, disconnectSolana, listSolanaWallets, onSolanaWallets, restoreSolana, signSolanaMessage, watchSolana, type SolanaWalletInfo } from "./solana";
import { connectStellar, disconnectStellar, restoreStellar, signBoth, watchStellar } from "./wallets";

export type Session = { base: `0x${string}`; stellar: string; solana?: string; writeBlocked: string | null };
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** Wallet and sign-in state shared by every page, so it survives navigation. */
function useSessionState() {
  const base = useBaseAccount();
  const [stellar, setStellar] = useState<string | null>(null);
  const [stellarNet, setStellarNet] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [walletsOpen, setWalletsOpen] = useState(false);
  const [solana, setSolana] = useState<string | null>(null);
  const [solanaWallet, setSolanaWallet] = useState<SolanaWalletInfo | null>(null);
  const [solanaWallets, setSolanaWallets] = useState<SolanaWalletInfo[]>([]);

  const reload = useCallback(() => api<Session | null>("/api/session").then(setSession, () => setSession(null)), []);
  useEffect(() => { void reload(); }, [reload]);
  // A wallet that already approved this site reconnects without a prompt.
  useEffect(() => { restoreStellar().then((a) => a && setStellar(a), () => {}); }, []);
  // Solana wallets announce themselves as their extensions load.
  useEffect(() => {
    const refresh = () => setSolanaWallets(listSolanaWallets().map((w) => ({ name: w.name, icon: w.icon })));
    refresh();
    restoreSolana().then((r) => { if (r) { setSolana(r.address); setSolanaWallet(r.wallet); } }, () => {});
    return onSolanaWallets(refresh);
  }, []);
  useEffect(() => {
    if (!solanaWallet) return;
    return watchSolana(solanaWallet.name, (address) => { setSolana(address); if (!address) setSolanaWallet(null); });
  }, [solanaWallet]);
  useEffect(() => {
    if (!stellar) return;
    return watchStellar(({ address, passphrase }) => {
      setStellarNet(passphrase || null);
      if (address && address !== stellar) setStellar(address);
    });
  }, [stellar]);

  return {
    evm: base.address,
    base,
    openBaseWallet: base.open,
    stellar,
    stellarNet,
    session,
    verified: !!session && session.base === base.address && session.stellar === stellar,
    walletsOpen,
    openWallets: () => setWalletsOpen(true),
    closeWallets: () => setWalletsOpen(false),
    connectStellar: async () => setStellar(await connectStellar()),
    async disconnectStellar() { await disconnectStellar(); setStellar(null); setStellarNet(null); },
    async verify() {
      const { nonce, message } = await api<{ nonce: string; message: string }>("/api/auth/challenge", { base: base.address, stellar });
      await api("/api/auth/verify", { nonce, ...(await signBoth(message, base.address!, stellar!)) });
      await reload();
    },
    solana,
    solanaWallet,
    solanaWallets,
    /** The connected Solana wallet is the one this sign-in proved. */
    solanaLinked: !!session?.solana && session.solana === solana,
    async connectSolana(name: string) {
      const r = await connectSolana(name);
      setSolana(r.address); setSolanaWallet(r.wallet);
    },
    async disconnectSolana() {
      await disconnectSolana(solanaWallet?.name);
      setSolana(null); setSolanaWallet(null);
      if (session?.solana) { await fetch("/api/auth/solana", { method: "DELETE" }).catch(() => {}); await reload(); }
    },
    /** Proves the Solana wallet belongs to whoever holds this sign-in. Signs no transaction. */
    async linkSolana() {
      if (!solana || !solanaWallet) throw new Error("Connect a Solana wallet first.");
      const { nonce, message } = await api<{ nonce: string; message: string }>("/api/auth/solana", { step: "challenge", solana });
      const signature = await signSolanaMessage(solanaWallet.name, solana, message);
      await api("/api/auth/solana", { step: "verify", nonce, signature: b64(signature) });
      await reload();
    },
    async signOut() {
      const res = await fetch("/api/session", { method: "DELETE" });
      if (!res.ok) throw new Error("Could not sign out.");
      setSession(null);
    },
  };
}

const Context = createContext<ReturnType<typeof useSessionState> | null>(null);
export function SessionProvider({ children }: { children: ReactNode }) {
  return <Context.Provider value={useSessionState()}>{children}</Context.Provider>;
}
export function useSession() {
  const value = useContext(Context);
  if (!value) throw new Error("useSession needs SessionProvider");
  return value;
}
