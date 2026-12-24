"use client";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useSession } from "../lib/session";
import { signAndSendSolana, waitForSolana } from "../lib/solana";

export type KaminoRouteRow = { routeId: string; symbol: string; decimals: number; state: string; reserve: string; usdcReserve: string; exposure: string; note: string | null; market: string };
export type Holding = { reserve: string; symbol: string; amount: string; valueUsd: string };
export type KaminoPosition = {
  obligation: string | null; slot: string; hasUnsupported: boolean;
  deposits: Holding[]; borrows: Holding[];
  loanToValue: string | null; liquidationLtv: string | null; borrowLimitUsd: string | null;
  collateralUsd: string; debtAdjustedUsd: string;
};
type Prepared = { summary: string; steps: string[]; programs: string[]; transaction: string; simulation: { unitsConsumed: string | null } };
type Mode = "deposit" | "borrow" | "repay" | "withdraw";
type Stage = "idle" | "checking" | "ready" | "signing" | "confirming" | "done";

const LABEL: Record<Mode, string> = { deposit: "Supply", borrow: "Borrow", repay: "Repay", withdraw: "Withdraw" };
const DONE: Record<Mode, string> = {
  deposit: "Collateral supplied to Kamino.", borrow: "USDC is in your Solana wallet.",
  repay: "Repayment confirmed.", withdraw: "Your tokens are back in your Solana wallet.",
};
const shown = (raw: bigint | string, d: number) => (Number(raw) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: Math.min(d, 6) });
const toInput = (raw: bigint | string, d: number) => (Number(raw) / 10 ** d).toFixed(d).replace(/\.?0+$/, "");
const valid = (v: string, d: number) => new RegExp(`^\\d{1,12}(\\.\\d{1,${d}})?$`).test(v) && Number(v) > 0;

/**
 * The Solana loan panel. Each action is prepared and simulated by the server for the linked wallet,
 * shown in plain words, then signed in the wallet. Supply and borrow only exist for routes switched on
 * for writes; repay and withdraw are always open for a loan the wallet already has.
 */
export function KaminoActions({ route, routes, position, onDone }: { route: KaminoRouteRow | null; routes: KaminoRouteRow[]; position: KaminoPosition | null; onDone: () => void }) {
  const { solana, solanaWallet, solanaLinked, openWallets } = useSession();
  const writable = !!route && route.state === "ENABLED_WRITE";
  const usdcDebt = (position?.borrows ?? []).filter((b) => routes.some((r) => r.usdcReserve === b.reserve)).reduce((x, b) => x + BigInt(b.amount), 0n);
  const holding = route ? position?.deposits.find((d) => d.reserve === route.reserve) ?? null : null;
  const can: Record<Mode, boolean> = { deposit: writable, borrow: writable, repay: usdcDebt > 0n, withdraw: !!holding && BigInt(holding.amount) > 0n };

  const [mode, setMode] = useState<Mode>("borrow");
  const [amount, setAmount] = useState("");
  const [all, setAll] = useState(false);
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [error, setError] = useState("");
  const [sig, setSig] = useState("");
  const [done, setDone] = useState<Mode | null>(null);

  const clear = () => { setAmount(""); setAll(false); setPrepared(null); setError(""); setStage("idle"); };
  useEffect(clear, [route?.routeId]);
  const pick = (m: Mode) => { setMode(m); clear(); setDone(null); setSig(""); };
  // Land on something this wallet can actually do.
  const active: Mode = can[mode] ? mode : (["borrow", "deposit", "repay", "withdraw"] as const).find((m) => can[m]) ?? mode;

  const isUsdc = active === "borrow" || active === "repay";
  const dec = isUsdc ? 6 : route?.decimals ?? 8;
  const unit = isUsdc ? "USDC" : route?.symbol ?? "";
  const busy = stage === "checking" || stage === "signing" || stage === "confirming";
  const bad = !!amount && !valid(amount, dec);
  const max = active === "withdraw" && holding ? BigInt(holding.amount) : active === "repay" ? usdcDebt : null;
  const hint = active === "withdraw" && holding ? `${shown(holding.amount, dec)} supplied`
    : active === "repay" ? `${shown(usdcDebt, 6)} owed`
    : active === "borrow" ? "Up to Equora's 35% limit and the 25 USDC pilot cap" : "Goes into your Kamino loan as collateral";

  async function check(e: React.FormEvent) {
    e.preventDefault();
    if (!route) return;
    setStage("checking"); setError(""); setPrepared(null); setSig(""); setDone(null);
    try {
      setPrepared(await api<Prepared>("/api/kamino/prepare", { route: route.routeId, action: active, amount: active === "repay" && all ? "all" : amount }));
      setStage("ready");
    } catch (err) { setError((err as Error).message); setStage("idle"); }
  }
  async function sign() {
    if (!prepared || !solana || !solanaWallet) return;
    setStage("signing"); setError("");
    try {
      const s = await signAndSendSolana(solanaWallet.name, solana, prepared.transaction);
      setSig(s); setStage("confirming");
      await waitForSolana(s);
      setDone(active); setStage("done"); setPrepared(null); setAmount(""); setAll(false); onDone();
    } catch (err) { setError((err as Error).message); setStage("ready"); }
  }

  return (
    <section className="rounded-[2rem] border border-line bg-ground/60 p-3 lg:sticky lg:top-24" aria-labelledby="sol-manage">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 pb-3 pt-2">
        <h2 id="sol-manage" className="font-display text-xl font-medium">Your Solana loan</h2>
        {solanaLinked && <div role="group" aria-label="Choose what to do" className="flex rounded-full bg-surface p-1 shadow-sm">
          {(["deposit", "borrow", "repay", "withdraw"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={active === m} disabled={busy || !can[m]} onClick={() => pick(m)}
              className={`min-h-9 rounded-full px-3 text-sm font-semibold transition-colors disabled:opacity-40 ${active === m ? "bg-ink text-white" : "text-muted hover:text-ink"}`}>{LABEL[m]}</button>
          ))}
        </div>}
      </div>

      {!solanaLinked ? (
        <div className="m-2 rounded-2xl bg-surface p-5 text-sm">
          <p className="font-semibold">Link a Solana wallet to use Kamino</p>
          <p className="mt-1 text-muted">Connect Phantom, Solflare or Backpack and sign one message to prove it is yours. Equora never holds your keys.</p>
          <button type="button" className="btn btn-primary mt-4 min-h-11 w-full" onClick={openWallets}>Connect a Solana wallet</button>
        </div>
      ) : !route ? (
        <div className="skeleton m-2 h-40 rounded-2xl text-ink" role="status"><span className="sr-only">Reading Kamino</span></div>
      ) : (
        <>
          {!writable && (
            <p className="mx-3 mb-2 rounded-xl bg-surface px-3 py-2 text-sm text-muted">
              {route.symbol} is read only in Equora for now. {can.repay || can.withdraw ? "You can still repay and withdraw." : "Repay and withdraw appear here if this wallet has a Kamino loan."}
            </p>
          )}
          <form className="space-y-2" onSubmit={check}>
            <div className={`rounded-2xl border bg-surface p-4 transition-colors focus-within:border-action ${bad ? "border-danger" : "border-line"} ${!can[active] || all ? "opacity-50" : ""}`}>
              <div className="flex items-center justify-between text-sm">
                <label htmlFor="sol-amount" className="text-muted">{LABEL[active]}</label>
                <span className="rounded-full bg-ground px-2 py-0.5 text-xs font-semibold">{unit}</span>
              </div>
              <input id="sol-amount" inputMode="decimal" autoComplete="off" placeholder="0.00" value={all ? "" : amount} disabled={busy || all || !can[active]}
                onChange={(e) => { setAmount(e.target.value.trim()); setPrepared(null); setStage("idle"); }} aria-invalid={bad}
                className="mt-1 w-full bg-transparent font-display text-4xl font-light tracking-tight outline-none placeholder:text-line" />
              <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted">
                <span>{bad ? <span className="text-danger">Use a number with up to {dec} decimals</span> : hint}</span>
                {max !== null && max > 0n && !all && (
                  <button type="button" disabled={busy} className="rounded-full border border-line px-2 py-0.5 font-semibold text-ink hover:border-ink" onClick={() => { setAmount(toInput(max, dec)); setPrepared(null); setStage("idle"); }}>Max</button>
                )}
              </div>
            </div>
            {active === "repay" && can.repay && (
              <label className="flex items-center gap-2 px-3 py-1 text-sm">
                <input type="checkbox" className="size-4 accent-action" checked={all} disabled={busy} onChange={(e) => { setAll(e.target.checked); setPrepared(null); setStage("idle"); }} />
                Repay everything, interest included
              </label>
            )}
            {!prepared && (
              <button className="btn btn-primary min-h-14 w-full text-base" disabled={busy || !can[active] || bad || (!all && !amount)}>
                {stage === "checking" ? "Simulating for your wallet…" : !can[active] ? "Not available here" : !all && !amount ? "Enter an amount" : "Review"}
              </button>
            )}
          </form>

          {prepared && (
            <div className="enter mt-2 rounded-2xl bg-surface p-4 text-sm">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted">You are about to</p>
              <p className="mt-1 font-display text-lg font-medium">{prepared.summary}</p>
              <ul className="mt-3 space-y-1 text-muted">
                <li className="flex justify-between gap-2"><span>Simulated</span><span className="text-room">Passed, just now</span></li>
                {prepared.simulation.unitsConsumed && <li className="flex justify-between gap-2"><span>Compute units</span><span className="text-ink">{Number(prepared.simulation.unitsConsumed).toLocaleString()}</span></li>}
                <li className="flex justify-between gap-2"><span>Programs</span><span className="text-right text-ink">{prepared.programs.join(", ")}</span></li>
              </ul>
              <details className="mt-2 text-xs text-muted"><summary className="cursor-pointer">{prepared.steps.length} steps in this transaction</summary>
                <ol className="mt-1 list-decimal pl-5">{prepared.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
              </details>
              <button type="button" className="btn btn-primary mt-4 min-h-14 w-full text-base" disabled={busy || !solanaWallet} onClick={sign}>
                {stage === "signing" ? `Waiting for ${solanaWallet?.name ?? "your wallet"}…` : stage === "confirming" ? "Confirming on Solana…" : `Sign in ${solanaWallet?.name ?? "your wallet"}`}
              </button>
              <button type="button" className="mt-2 w-full text-center text-xs text-muted underline" disabled={busy} onClick={clear}>Change the amount</button>
            </div>
          )}
        </>
      )}

      <div aria-live="polite">
        {error && <p className="enter mx-3 mt-3 text-sm text-danger">{error}</p>}
        {done && (
          <div className="enter m-2 rounded-2xl bg-room/10 p-4 text-sm" role="status">
            <p className="font-semibold text-room">{DONE[done]}</p>
            {sig && <a className="text-action underline" href={`https://solscan.io/tx/${sig}`} target="_blank" rel="noreferrer">View on Solscan</a>}
          </div>
        )}
        {!done && sig && <p className="mx-3 mt-2 text-xs"><a className="text-action underline" href={`https://solscan.io/tx/${sig}`} target="_blank" rel="noreferrer">View on Solscan</a></p>}
      </div>
      <p className="px-3 pb-1 pt-3 text-xs text-muted">Kamino runs the loan on chain. Equora prepares and simulates each step; your wallet shows it before you approve.</p>
    </section>
  );
}
