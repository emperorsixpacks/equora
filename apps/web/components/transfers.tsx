"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { newEventAccount, signAndSendSolana, waitForSolana } from "../lib/solana";
import { send, sendStellar, type PreparedCall } from "../lib/wallets";
import { Shell } from "./shell";

type Direction = "to_stellar" | "to_base" | "sol_to_stellar" | "stellar_to_sol";
type Transfer = { id: string; direction: Direction; burnTx: string; mintTx: string | null; state: string; amount: string | null; error: string | null };
type Net = { env: "testnet" | "mainnet"; baseChainId: number; solanaChain: string; stellarRpcUrl: string; passphrase: string };
type Chain = "Base" | "Solana" | "Stellar";

/** Each route: where the burn happens, where the mint happens. */
const ROUTES: Record<Direction, { from: Chain; to: Chain }> = {
  to_stellar: { from: "Base", to: "Stellar" },
  to_base: { from: "Stellar", to: "Base" },
  sol_to_stellar: { from: "Solana", to: "Stellar" },
  stellar_to_sol: { from: "Stellar", to: "Solana" },
};
const label = (d: Direction) => `${ROUTES[d].from} to ${ROUTES[d].to}`;
const DOT: Record<Chain, string> = { Base: "bg-action", Solana: "bg-[linear-gradient(135deg,#9945ff,#14f195)]", Stellar: "bg-ink" };

const STEPS = ["Sent from source", "Attested by Circle", "Received"];
/** How many steps are proven done. */
const done = (s: string) => ({ BURN_PENDING: 0, ATTESTATION_PENDING: 1, ATTESTED: 2, MINT_PENDING: 2, COMPLETE: 3 })[s] ?? 0;
const STATUS: Record<string, string> = {
  BURN_PENDING: "Waiting for the source chain to confirm.",
  ATTESTATION_PENDING: "In transit. Circle is waiting for finality, which can take a while. Do not send again.",
  ATTESTED: "Ready to receive. Confirm it in your destination wallet.",
  MINT_PENDING: "Receiving.",
  COMPLETE: "Arrived.",
  BURN_FAILED: "Nothing left your wallet.",
  BLOCKED: "Stopped: this transaction does not match your wallets.",
};

export function Transfers() {
  const [net, setNet] = useState<Net | null>(null);
  const { session: user, openWallets, solana, solanaWallet, solanaLinked, signStellarTx } = useSession();
  const [solAccount, setSolAccount] = useState<{ address: string; exists: boolean; balance: string } | null>(null);
  const [list, setList] = useState<Transfer[]>([]);
  const [direction, setDirection] = useState<Direction>("to_stellar");
  const [amount, setAmount] = useState("");
  const [existing, setExisting] = useState("");
  const [status, setStatus] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => api<Transfer[]>("/api/transfers").then(setList, (e) => setStatus({ text: e.message, failed: true })), []);
  useEffect(() => {
    api<Net>("/api/bridge/config").then(setNet, (e) => setStatus({ text: e.message, failed: true }));
  }, []);
  useEffect(() => { if (!user) return; void refresh(); const t = setInterval(refresh, 5000); return () => clearInterval(t); }, [user, refresh]);
  const loadSolAccount = useCallback(() => {
    if (!solanaLinked) return setSolAccount(null);
    api<{ address: string; exists: boolean; balance: string }>("/api/bridge/solana-account").then(setSolAccount, () => setSolAccount(null));
  }, [solanaLinked]);
  useEffect(loadSolAccount, [loadSolAccount]);
  const cluster = net?.env === "mainnet" ? "mainnet" : "devnet";
  const solanaSend = async (transaction: string, coSigners?: Awaited<ReturnType<typeof newEventAccount>>[]) => {
    if (!solana || !solanaWallet) throw new Error("Connect your linked Solana wallet first.");
    return signAndSendSolana(solanaWallet.name, solana, transaction, { chain: net!.solanaChain, coSigners });
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setStatus(null);
    try { await fn(); } catch (e) { setStatus({ text: (e as Error).message.split("\n")[0]!, failed: true }); }
    finally { setBusy(false); await refresh(); }
  };
  const say = (text: string) => setStatus({ text });
  const track = (dir: Direction, burnTx: string) => api("/api/transfers", { direction: dir, burnTx });

  /** Base burns are recorded right after broadcast, Stellar burns right before it. */
  const record = async (dir: Direction, hash: string) => {
    say(`Transaction ${hash}`);
    await track(dir, hash).catch(() => {
      setExisting(hash);
      throw new Error(dir === "to_stellar" || dir === "sol_to_stellar"
        ? `Sent but not recorded. Save this hash and track it below: ${hash}`
        : "Could not record the transfer, so nothing was sent. Try again.");
    });
  };

  const bridge = () => run(async () => {
    const body = { direction, amount };
    if (direction === "sol_to_stellar") {
      // A one-time key for Circle's event record: generated here, never sent anywhere, co-signs the burn.
      const event = await newEventAccount();
      const tx = await api<{ transaction: string }>("/api/bridge/burn", { ...body, eventAccount: event.address });
      say(`Send USDC to Stellar: confirm in ${solanaWallet?.name ?? "your Solana wallet"}.`);
      const sig = await solanaSend(tx.transaction, [event]);
      await record(direction, sig);
    } else if (direction === "to_stellar") {
      const { calls } = await api<{ calls: PreparedCall[] }>("/api/bridge/burn", body);
      for (const [i, call] of calls.entries()) {
        say(`${call.summary}: confirm in your wallet.`);
        let recorded = Promise.resolve();
        await send(call, (hash) => { if (i === calls.length - 1) recorded = record(direction, hash); });
        await recorded;
      }
    } else {
      for (const step of ["approve", "burn"] as const) {
        const { xdr } = await api<{ xdr: string }>("/api/bridge/burn", { ...body, step });
        say(`${step === "approve" ? "Allow Circle to take the USDC" : `Send USDC to ${ROUTES[direction].to}`}: confirm in your wallet.`);
        await sendStellar(xdr, signStellarTx, net!, async (hash) => { if (step === "burn") await record(direction, hash); });
      }
    }
    setAmount("");
    say("Sent. Progress appears below.");
  });

  const receive = (t: Transfer) => run(async () => {
    const url = `/api/transfers/${t.id}/mint`;
    const prepared = await api<{ xdr?: string; call?: PreparedCall; solana?: { transaction: string } }>(url);
    const report = async (mintTx: string) => void (await api(url, { mintTx }));
    say("Confirm in your wallet.");
    if (prepared.solana) {
      const sig = await solanaSend(prepared.solana.transaction);
      await report(sig);
      await waitForSolana(sig, undefined, cluster);
    } else if (prepared.xdr) await sendStellar(prepared.xdr, signStellarTx, net!, report);
    else {
      let reported = Promise.resolve();
      await send(prepared.call!, (hash) => { reported = report(hash); });
      await reported;
    }
    say("Received. Verifying.");
  });

  const createSolAccount = () => run(async () => {
    const tx = await api<{ transaction: string }>("/api/bridge/solana-account", {});
    say("Create your Solana USDC account: confirm in your wallet.");
    await waitForSolana(await solanaSend(tx.transaction), undefined, cluster);
    say("USDC account ready.");
    loadSolAccount();
  });

  const link = (t: Transfer, hash: string, leg: "burn" | "mint") => {
    const chain = leg === "burn" ? ROUTES[t.direction].from : ROUTES[t.direction].to;
    const testnet = net?.env === "testnet";
    if (chain === "Base") return `https://${testnet ? "sepolia." : ""}basescan.org/tx/${hash}`;
    if (chain === "Solana") return `https://solscan.io/tx/${hash}${testnet ? "?cluster=devnet" : ""}`;
    return `https://stellar.expert/explorer/${testnet ? "testnet" : "public"}/tx/${hash}`;
  };
  const needsSolana = ROUTES[direction].from === "Solana" || ROUTES[direction].to === "Solana";
  const missingAccount = direction === "stellar_to_sol" && solAccount && !solAccount.exists;
  return (
    <Shell>
      <div className="mx-auto max-w-3xl">
      <h1 className="text-4xl font-light tracking-tight sm:text-5xl">Move USDC to and from Stellar</h1>
      <p className="mt-2 text-muted">Native USDC through Circle's CCTP, from Base or Solana. Your stock and your loan stay where they are.</p>
      {net && (
        <p className={`mt-2 ${net.env === "testnet" ? "font-semibold text-caution" : "text-muted"}`}>
          {net.env === "testnet" ? "Test networks: Base Sepolia, Solana devnet and Stellar testnet. No real money moves." : "Mainnet: Base, Solana and the Stellar public network."}
        </p>
      )}

      {user === null ? (
        <p className="mt-8"><button type="button" className="font-semibold text-action underline" onClick={openWallets}>Sign in with your wallets</button> to send or track a transfer.</p>
      ) : user && (
        <>
          <div className="mt-6 rounded-[2rem] border border-line bg-surface p-6">
            <div role="radiogroup" aria-label="Route" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {(Object.keys(ROUTES) as Direction[]).map((d) => (
                <button key={d} type="button" role="radio" aria-checked={direction === d} disabled={busy} onClick={() => { setDirection(d); setStatus(null); }}
                  className={`rounded-2xl border px-3 py-3 text-left text-sm transition-colors ${direction === d ? "border-action shadow-[0_0_0_1px_var(--color-action)]" : "border-line hover:border-ink/30"}`}>
                  <span className="flex items-center gap-1.5 font-semibold">
                    <span aria-hidden="true" className={`size-2 rounded-full ${DOT[ROUTES[d].from]}`} />{ROUTES[d].from}
                    <span aria-hidden="true" className="text-muted">→</span>
                    <span aria-hidden="true" className={`size-2 rounded-full ${DOT[ROUTES[d].to]}`} />{ROUTES[d].to}
                  </span>
                  <span className="sr-only">{label(d)}</span>
                </button>
              ))}
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-[1fr_auto] sm:items-end">
              <label className="text-sm text-muted">Amount in USDC
                <input className="field" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
              </label>
              <button className="btn btn-primary" disabled={busy || !net || !amount || (needsSolana && !solanaLinked) || !!missingAccount} onClick={bridge}>Send USDC</button>
            </div>
            {needsSolana && !solanaLinked && (
              <p className="mt-3 text-sm text-muted"><button type="button" className="font-semibold text-action underline" onClick={openWallets}>Link a Solana wallet</button> to use this route.</p>
            )}
            {missingAccount && (
              <p className="mt-3 text-sm">
                Your Solana wallet has no USDC account yet, so USDC sent to it could not land.{" "}
                <button type="button" className="font-semibold text-action underline" disabled={busy} onClick={createSolAccount}>Create it</button> (a small rent deposit in SOL, no funds move).
              </p>
            )}
            {direction === "sol_to_stellar" && solanaLinked && (
              <p className="mt-3 text-xs text-muted">Your wallet also pays a small refundable rent for Circle's transfer record on Solana.</p>
            )}
          </div>
          {status && <p aria-live="polite" className={`mt-3 text-sm break-all ${status.failed ? "text-danger" : ""}`}>{status.text}</p>}

          <h2 className="mt-10 text-lg font-semibold">Your transfers</h2>
          {list.length === 0 && <p className="mt-3 text-muted">No transfers yet.</p>}
          <ul className="mt-3 space-y-3 empty:hidden">
            {list.map((t) => (
              <li key={t.id} className="enter rounded-[2rem] border border-line bg-surface p-6">
                <div className="flex justify-between gap-4 font-medium">
                  <span>{label(t.direction)}</span>
                  <span>{t.amount ? `${Number(t.amount) / 1e6} USDC` : "amount not yet verified"}</span>
                </div>
                <ol className="mt-3 grid grid-cols-3 gap-1 text-xs">
                  {STEPS.map((step, i) => (
                    <li key={step} className={`border-t-4 pt-1.5 transition-colors duration-500 ${i < done(t.state) ? "border-room" : i === done(t.state) && t.state !== "BURN_FAILED" && t.state !== "BLOCKED" ? "animate-pulse border-action motion-reduce:animate-none" : "border-line text-muted"}`}>{step}{i < done(t.state) && <span className="sr-only"> (done)</span>}</li>
                  ))}
                </ol>
                <p className="mt-2 text-sm">{STATUS[t.state] ?? t.state}</p>
                {t.error && <p className="text-sm text-danger">{t.error}</p>}
                <div className="mt-2 flex flex-wrap items-center gap-4 text-sm">
                  {t.state === "ATTESTED" && <button className="btn btn-primary" disabled={busy || !net} onClick={() => receive(t)}>Receive USDC</button>}
                  <a className="text-action underline" href={link(t, t.burnTx, "burn")} target="_blank" rel="noreferrer">Source transaction</a>
                  {t.mintTx && <a className="text-action underline" href={link(t, t.mintTx, "mint")} target="_blank" rel="noreferrer">Destination transaction</a>}
                </div>
              </li>
            ))}
          </ul>

          <details className="mt-8">
            <summary className="cursor-pointer text-sm font-semibold">Track a transfer you already sent</summary>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <label className="min-w-0 flex-1 text-sm text-muted">Source transaction ({ROUTES[direction].from})
                <input className="field" value={existing} onChange={(e) => setExisting(e.target.value.trim())} />
              </label>
              <button className="btn btn-secondary" disabled={busy || !existing} onClick={() => run(async () => { await track(direction, existing); setExisting(""); })}>Track transfer</button>
            </div>
          </details>
        </>
      )}
      </div>
    </Shell>
  );
}
