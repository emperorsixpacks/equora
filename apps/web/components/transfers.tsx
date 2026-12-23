"use client";
import { useCallback, useEffect, useState } from "react";
import { useBaseAccount } from "../lib/use-base-account";
import { send, sendStellar, type PreparedCall } from "../lib/wallets";

type Direction = "to_stellar" | "to_base";
type Transfer = { id: string; direction: Direction; burnTx: string; mintTx: string | null; state: string; amount: string | null; error: string | null };
type Net = { env: "testnet" | "mainnet"; baseChainId: number; stellarRpcUrl: string; passphrase: string };

async function api<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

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
  const wallet = useBaseAccount();
  const [net, setNet] = useState<Net | null>(null);
  const [user, setUser] = useState<{ base: `0x${string}`; stellar: string } | null | undefined>();
  const [list, setList] = useState<Transfer[]>([]);
  const [direction, setDirection] = useState<Direction>("to_stellar");
  const [amount, setAmount] = useState("");
  const [existing, setExisting] = useState("");
  const [status, setStatus] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => api<Transfer[]>("/api/transfers").then(setList, (e) => setStatus({ text: e.message, failed: true })), []);
  useEffect(() => {
    api<Net>("/api/bridge/config").then(setNet, (e) => setStatus({ text: e.message, failed: true }));
    api<typeof user>("/api/session").then(setUser, () => setUser(null));
  }, []);
  useEffect(() => { if (!user) return; void refresh(); const t = setInterval(refresh, 5000); return () => clearInterval(t); }, [user, refresh]);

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
      throw new Error(dir === "to_stellar"
        ? `Sent but not recorded. Save this hash and track it below: ${hash}`
        : "Could not record the transfer, so nothing was sent. Try again.");
    });
  };

  const bridge = () => run(async () => {
    const body = { direction, amount };
    if (direction === "to_stellar") {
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
        say(`${step === "approve" ? "Allow Circle to take the USDC" : "Send USDC to Base"}: confirm in your wallet.`);
        await sendStellar(xdr, user!.stellar, net!, async (hash) => { if (step === "burn") await record(direction, hash); });
      }
    }
    setAmount("");
    say("Sent. Progress appears below.");
  });

  const receive = (t: Transfer) => run(async () => {
    const url = `/api/transfers/${t.id}/mint`;
    const prepared = await api<{ xdr?: string; call?: PreparedCall }>(url);
    const report = async (mintTx: string) => void (await api(url, { mintTx }));
    say("Confirm in your wallet.");
    if (prepared.xdr) await sendStellar(prepared.xdr, user!.stellar, net!, report);
    else {
      let reported = Promise.resolve();
      await send(prepared.call!, (hash) => { reported = report(hash); });
      await reported;
    }
    say("Received. Verifying.");
  });

  const link = (t: Transfer, hash: string, leg: "burn" | "mint") => {
    const onBase = (t.direction === "to_stellar") === (leg === "burn");
    const testnet = net?.env === "testnet";
    return onBase ? `https://${testnet ? "sepolia." : ""}basescan.org/tx/${hash}` : `https://stellar.expert/explorer/${testnet ? "testnet" : "public"}/tx/${hash}`;
  };
  const field = "mt-1 min-h-11 w-full border border-line bg-surface px-3";

  return (
    <main className="mx-auto max-w-3xl px-5 py-8">
      <header className="flex items-center justify-between gap-4">
        <a className="text-xl font-bold" href="/">Equora</a>
        <div className="flex items-center gap-4">
          <a className="text-sm text-action underline" href="/">Loan</a>
          <button className="min-h-11 border border-ink px-4 text-sm font-semibold" onClick={wallet.open}>
            {wallet.address ? `Base ${wallet.address.slice(0, 6)}…${wallet.address.slice(-4)}` : "Connect Base"}
          </button>
        </div>
      </header>
      <h1 className="mt-10 text-3xl font-semibold">Move USDC between Base and Stellar</h1>
      {net && (
        <p className={`mt-2 ${net.env === "testnet" ? "font-semibold text-caution" : "text-muted"}`}>
          {net.env === "testnet" ? "Test networks: Base Sepolia and Stellar testnet. No real money moves." : "Mainnet: Base and the Stellar public network."}
        </p>
      )}

      {user === null ? (
        <p className="mt-8"><a className="text-action underline" href="/">Verify your wallets</a> to send or track a transfer.</p>
      ) : user && (
        <>
          <div className="mt-8 grid gap-4 border border-line bg-surface p-5 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <label className="text-sm text-muted">Direction
              <select className={field} value={direction} onChange={(e) => setDirection(e.target.value as Direction)}>
                <option value="to_stellar">Base to Stellar</option>
                <option value="to_base">Stellar to Base</option>
              </select>
            </label>
            <label className="text-sm text-muted">Amount in USDC
              <input className={field} inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
            </label>
            <button className="min-h-11 bg-action px-6 font-semibold text-surface" disabled={busy || !net || !amount} onClick={bridge}>Send USDC</button>
          </div>
          {status && <p aria-live="polite" className={`mt-3 text-sm break-all ${status.failed ? "text-danger" : ""}`}>{status.text}</p>}

          <h2 className="mt-10 text-lg font-semibold">Your transfers</h2>
          {list.length === 0 && <p className="mt-3 text-muted">No transfers yet.</p>}
          <ul className="mt-3 divide-y divide-line border-y border-line empty:hidden">
            {list.map((t) => (
              <li key={t.id} className="py-4">
                <div className="flex justify-between gap-4 font-medium">
                  <span>{t.direction === "to_stellar" ? "Base to Stellar" : "Stellar to Base"}</span>
                  <span>{t.amount ? `${Number(t.amount) / 1e6} USDC` : "amount not yet verified"}</span>
                </div>
                <ol className="mt-3 grid grid-cols-3 gap-1 text-xs">
                  {STEPS.map((step, i) => (
                    <li key={step} className={`border-t-4 pt-1 ${i < done(t.state) ? "border-ink" : "border-line text-muted"}`}>{step}{i < done(t.state) && <span className="sr-only"> (done)</span>}</li>
                  ))}
                </ol>
                <p className="mt-2 text-sm">{STATUS[t.state] ?? t.state}</p>
                {t.error && <p className="text-sm text-danger">{t.error}</p>}
                <div className="mt-2 flex flex-wrap items-center gap-4 text-sm">
                  {t.state === "ATTESTED" && <button className="min-h-11 bg-ink px-4 font-semibold text-surface" disabled={busy || !net} onClick={() => receive(t)}>Receive USDC</button>}
                  <a className="text-action underline" href={link(t, t.burnTx, "burn")} target="_blank" rel="noreferrer">Source transaction</a>
                  {t.mintTx && <a className="text-action underline" href={link(t, t.mintTx, "mint")} target="_blank" rel="noreferrer">Destination transaction</a>}
                </div>
              </li>
            ))}
          </ul>

          <details className="mt-8">
            <summary className="cursor-pointer text-sm font-semibold">Track a transfer you already sent</summary>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <label className="min-w-0 flex-1 text-sm text-muted">Source transaction hash ({direction === "to_stellar" ? "Base" : "Stellar"})
                <input className={field} value={existing} onChange={(e) => setExisting(e.target.value.trim())} />
              </label>
              <button className="min-h-11 border border-ink px-4 text-sm font-semibold" disabled={busy || !existing} onClick={() => run(async () => { await track(direction, existing); setExisting(""); })}>Track transfer</button>
            </div>
          </details>
        </>
      )}
    </main>
  );
}
