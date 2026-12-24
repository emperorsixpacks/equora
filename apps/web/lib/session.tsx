"use client";
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import { useBaseAccount } from "./use-base-account";
import { connectStellar, disconnectStellar, restoreStellar, signBoth, watchStellar } from "./wallets";

export type Session = { base: `0x${string}`; stellar: string; writeBlocked: string | null };

/** Wallet and sign-in state shared by every page, so it survives navigation. */
function useSessionState() {
  const base = useBaseAccount();
  const [stellar, setStellar] = useState<string | null>(null);
  const [stellarNet, setStellarNet] = useState<string | null>(null);
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [walletsOpen, setWalletsOpen] = useState(false);

  const reload = useCallback(() => api<Session | null>("/api/session").then(setSession, () => setSession(null)), []);
  useEffect(() => { void reload(); }, [reload]);
  // A wallet that already approved this site reconnects without a prompt.
  useEffect(() => { restoreStellar().then((a) => a && setStellar(a), () => {}); }, []);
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
