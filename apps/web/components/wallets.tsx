"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { short } from "../lib/api";
import { useSession } from "../lib/session";
import { APP_NETWORK_NAME, APP_PASSPHRASE } from "../lib/stellar-wallet";

function Copy({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="rounded-full px-2 py-0.5 text-xs font-semibold text-action hover:bg-ground"
      onClick={() => navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }, () => {})}>
      {done ? "Copied" : "Copy"}
    </button>
  );
}

function Card({ chain, role, icon, connected, children }: { chain: string; role: string; icon: ReactNode; connected: boolean; children: ReactNode }) {
  return (
    <section aria-label={`${chain} wallet`} className={`flex flex-col rounded-2xl border p-4 transition-colors ${connected ? "border-action/40 bg-action/[0.04]" : "border-line bg-surface"}`}>
      <div className="flex items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-full bg-ground">{icon}</span>
        <div className="min-w-0">
          <p className="font-semibold">{chain}</p>
          <p className="text-xs text-muted">{role}</p>
        </div>
        <span className={`ml-auto shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold ${connected ? "bg-room/10 text-room" : "bg-ground text-muted"}`}>{connected ? "Connected" : "Not connected"}</span>
      </div>
      <div className="mt-4 flex flex-1 flex-col">{children}</div>
    </section>
  );
}

const BaseIcon = <span aria-hidden="true" className="size-6 rounded-full bg-action" />;
const StellarIcon = <svg viewBox="0 0 24 24" className="size-6 text-ink" aria-hidden="true"><path d="M12 1.5 14.6 9.4 22.5 12l-7.9 2.6L12 22.5l-2.6-7.9L1.5 12l7.9-2.6Z" fill="currentColor" /></svg>;

/** Both wallets side by side, then the sign-in that proves one person holds them. */
export function WalletsPanel({ onSignedIn, stacked = false }: { onSignedIn?: () => void; stacked?: boolean }) {
  const s = useSession();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const run = (name: string, fn: () => Promise<void>) => async () => {
    setBusy(name); setError("");
    try { await fn(); } catch (e) { setError((e as Error).message.split("\n")[0]!); }
    finally { setBusy(null); }
  };
  const wrongBase = !!s.evm && s.base.chainId !== null && s.base.chainId !== 8453;
  const wrongStellar = !!s.stellar && !!s.stellarNet && s.stellarNet !== APP_PASSPHRASE;
  const both = !!s.evm && !!s.stellar;
  const otherSession = !!s.session && both && !s.verified;

  return (
    <div>
      <div className={`grid gap-3 ${stacked ? "" : "sm:grid-cols-2"}`}>
        <Card chain="Base" role="Holds your stock tokens and the loan" connected={!!s.evm}
          icon={s.base.wallet?.icon ? <img src={s.base.wallet.icon} alt="" className="size-10" /> : BaseIcon}>
          {s.evm ? (
            <>
              <p className="text-sm text-muted">{s.base.wallet?.name ?? "Wallet"}</p>
              <p className="flex items-center gap-1 font-display text-lg">{short(s.evm)}<Copy text={s.evm} /></p>
              {wrongBase
                ? <p className="mt-2 rounded-xl bg-caution/10 px-3 py-2 text-sm text-caution">On {s.base.networkName ?? "another network"}. The loan runs on Base mainnet. <button type="button" className="font-semibold underline" onClick={run("switch", s.base.switchToBase)}>Switch to Base</button></p>
                : <p className="mt-1 text-xs text-muted">Base mainnet</p>}
              <div className="mt-auto flex gap-2 pt-4">
                <button type="button" className="btn btn-secondary min-h-9 flex-1 text-sm" onClick={s.openBaseWallet}>Change</button>
                <button type="button" className="btn min-h-9 flex-1 text-sm text-muted hover:text-danger" disabled={busy !== null} onClick={run("base-off", s.base.disconnect)}>Disconnect</button>
              </div>
            </>
          ) : (
            <>
              <p className="mb-4 text-sm text-muted">MetaMask, Coinbase Wallet, Rabby or any wallet that works with WalletConnect.</p>
              <button type="button" className="btn btn-primary mt-auto w-full" onClick={s.openBaseWallet}>Connect Base wallet</button>
            </>
          )}
        </Card>

        <Card chain="Stellar" role="Receives the USDC you borrow" connected={!!s.stellar} icon={StellarIcon}>
          {s.stellar ? (
            <>
              <p className="text-sm text-muted">{s.stellarKit === "Brim" ? "Connected through Brim" : "Varial"}</p>
              <p className="flex items-center gap-1 font-display text-lg">{short(s.stellar)}<Copy text={s.stellar} /></p>
              {wrongStellar
                ? <p className="mt-2 rounded-xl bg-caution/10 px-3 py-2 text-sm text-caution">Your wallet is on another Stellar network. Switch it to {APP_NETWORK_NAME === "mainnet" ? "Mainnet" : "Testnet"} in your wallet.</p>
                : <p className="mt-1 text-xs text-muted">Stellar {APP_NETWORK_NAME}</p>}
              <div className="mt-auto flex gap-2 pt-4">
                <button type="button" className="btn btn-secondary min-h-9 flex-1 text-sm" disabled={busy !== null} onClick={run("stellar", s.connectStellar)}>Change</button>
                <button type="button" className="btn min-h-9 flex-1 text-sm text-muted hover:text-danger" disabled={busy !== null} onClick={run("stellar-off", s.disconnectStellar)}>Disconnect</button>
              </div>
            </>
          ) : (
            <>
              <p className="mb-4 text-sm text-muted">{s.stellarKit === "Brim" ? "Varial (formerly Freighter), LOBSTR, xBull, Albedo, Rabet, Hana or any WalletConnect wallet." : "Uses the Varial browser extension (formerly Freighter)."}</p>
              <button type="button" className={`btn mt-auto w-full ${s.evm ? "btn-primary" : "btn-secondary"}`} disabled={busy !== null} onClick={run("stellar", s.connectStellar)}>
                {busy === "stellar" && s.stellarKit !== "Brim" ? "Waiting for Varial…" : "Connect Stellar wallet"}
              </button>
            </>
          )}
        </Card>
      </div>

      <div className="mt-3 rounded-2xl bg-ground p-4">
        {s.verified ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-semibold text-room">Signed in with both wallets</p>
              <p className="text-sm text-muted">The session lasts an hour. Each transaction still needs your wallet's confirmation.</p>
            </div>
            <button type="button" className="btn btn-secondary min-h-9 text-sm" disabled={busy !== null} onClick={run("out", s.signOut)}>Sign out</button>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="font-semibold">Prove both wallets are yours</p>
              <p className="text-sm text-muted">
                {otherSession ? "You're signed in with different wallets. Sign in again with these two."
                  : both ? "Sign one message in each wallet. It moves no money."
                  : "Connect both wallets first."}
              </p>
            </div>
            <button type="button" className="btn btn-primary" disabled={!both || busy !== null}
              onClick={run("verify", async () => { await s.verify(); onSignedIn?.(); })}>
              {busy === "verify" ? "Check your wallets…" : "Sign in"}
            </button>
          </div>
        )}
      </div>
      <SolanaRow busy={busy} run={run} />
      <p className="mt-3 min-h-5 text-sm text-danger" role="alert">{error}</p>
    </div>
  );
}

const SolanaIcon = <svg viewBox="0 0 24 24" className="size-5 text-ink" aria-hidden="true"><path d="M5 6.5h12.5L19 5H6.5zM5 12.75h12.5L19 11.25H6.5zM6.5 19H19l-1.5-1.5H5z" fill="currentColor" /></svg>;

/** Optional third wallet: links a Solana address to the sign-in, for Kamino xStocks positions. */
function SolanaRow({ busy, run }: { busy: string | null; run: (name: string, fn: () => Promise<void>) => () => Promise<void> }) {
  const s = useSession();
  return (
    <section aria-label="Solana wallet" className={`mt-3 rounded-2xl border p-4 ${s.solanaLinked ? "border-action/40 bg-action/[0.04]" : "border-line bg-surface"}`}>
      <div className="flex items-center gap-3">
        <span className="grid size-10 shrink-0 place-items-center overflow-hidden rounded-full bg-ground">
          {s.solanaWallet?.icon ? <img src={s.solanaWallet.icon} alt="" className="size-10" /> : SolanaIcon}
        </span>
        <div className="min-w-0">
          <p className="font-semibold">Solana <span className="font-normal text-muted">(optional)</span></p>
          <p className="text-xs text-muted">Holds xStocks for Kamino</p>
        </div>
        <span className={`ml-auto shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold ${s.solanaLinked ? "bg-room/10 text-room" : s.solana ? "bg-caution/10 text-caution" : "bg-ground text-muted"}`}>
          {s.solanaLinked ? "Linked" : s.solana ? "Not linked" : "Not connected"}
        </span>
      </div>
      {s.solana ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <p className="mr-auto flex items-center gap-1 font-display text-lg">{short(s.solana)}<Copy text={s.solana} /></p>
          {!s.solanaLinked && (
            <button type="button" className="btn btn-primary min-h-9 text-sm" disabled={!s.verified || busy !== null} title={s.verified ? undefined : "Sign in with Base and Stellar first"}
              onClick={run("solana-link", s.linkSolana)}>
              {busy === "solana-link" ? "Check your wallet…" : s.verified ? "Link to sign-in" : "Sign in first to link"}
            </button>
          )}
          <button type="button" className="btn min-h-9 text-sm text-muted hover:text-danger" disabled={busy !== null} onClick={run("solana-off", s.disconnectSolana)}>Disconnect</button>
        </div>
      ) : s.solanaWallets.length ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {s.solanaWallets.map((w) => (
            <button key={w.name} type="button" className="btn btn-secondary min-h-9 gap-2 text-sm" disabled={busy !== null} onClick={run(`solana:${w.name}`, () => s.connectSolana(w.name))}>
              <img src={w.icon} alt="" className="size-5 rounded" />{busy === `solana:${w.name}` ? `Waiting for ${w.name}…` : w.name}
            </button>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-sm text-muted">No Solana wallet found in this browser. Phantom, Solflare and Backpack work.</p>
      )}
    </section>
  );
}

/** Equora's own wallet window. Steps aside while Reown's picker is open, then comes back. */
export function WalletsDialog() {
  const s = useSession();
  const ref = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  const hidden = s.walletsOpen && s.base.modalOpen;

  useEffect(() => {
    if (!s.walletsOpen) return;
    opener.current = document.activeElement;
    ref.current?.querySelector<HTMLElement>("button")?.focus();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape" && !s.base.modalOpen) s.closeWallets(); };
    addEventListener("keydown", key);
    return () => { removeEventListener("keydown", key); (opener.current as HTMLElement | null)?.focus?.(); };
  }, [s.walletsOpen]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!s.walletsOpen) return null;
  return (
    <div className={`fixed inset-0 z-50 flex items-end justify-center p-3 transition-opacity sm:items-center ${hidden ? "pointer-events-none opacity-0" : "opacity-100"}`}>
      <div className="absolute inset-0 bg-ink/40 backdrop-blur-sm" onClick={s.closeWallets} aria-hidden="true" />
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="wallets-title"
        className="dialog-in relative max-h-[92dvh] w-full max-w-2xl overflow-y-auto rounded-[2rem] bg-surface p-5 shadow-2xl sm:p-7">
        <div className="mb-5 flex items-start justify-between gap-4">
          <div>
            <h2 id="wallets-title" className="text-2xl font-medium">Your wallets</h2>
            <p className="text-sm text-muted">Equora uses one wallet on each network. Your keys never leave them.</p>
          </div>
          <button type="button" aria-label="Close" className="grid size-9 shrink-0 place-items-center rounded-full bg-ground text-lg hover:bg-line" onClick={s.closeWallets}>×</button>
        </div>
        <WalletsPanel onSignedIn={() => setTimeout(s.closeWallets, 900)} />
      </div>
    </div>
  );
}

/** The navigation button: both wallets' status at a glance. */
export function WalletsButton({ dark = false }: { dark?: boolean }) {
  const s = useSession();
  const dot = (on: boolean) => <span aria-hidden="true" className={`size-2 rounded-full ${on ? "bg-room" : "bg-line"}`} />;
  const label = !s.evm && !s.stellar ? "Connect wallets" : null;
  return (
    <button type="button" className={`btn min-h-10 gap-3 text-sm ${dark ? "bg-white text-ink hover:bg-white/90" : "btn-secondary"}`} onClick={s.openWallets} aria-haspopup="dialog">
      {label ?? (
        <>
          <span className="flex items-center gap-1.5">{dot(!!s.evm)}{s.evm ? short(s.evm) : "Base"}</span>
          <span className="flex items-center gap-1.5">{dot(!!s.stellar)}{s.stellar ? short(s.stellar) : "Stellar"}</span>
          {s.solana && <span className="hidden items-center gap-1.5 sm:flex">{dot(s.solanaLinked)}{short(s.solana)}</span>}
        </>
      )}
      {s.evm && s.stellar && !s.verified && <span className="rounded-full bg-stellar px-2 py-0.5 text-xs font-bold text-ink">Sign in</span>}
    </button>
  );
}
