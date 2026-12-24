"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { parseUnits } from "viem";
import { after, maxWithdraw, pricePerToken, summarise, type Change } from "../../../packages/risk/src/scenario";
import { api } from "../lib/api";
import { pct, roomPct, tokens, usdc } from "../lib/format";
import { useSession, type Session } from "../lib/session";
import { send, type PreparedCall } from "../lib/wallets";
import type { RouteInfo } from "./markets";
import { Term, TIPS } from "./term";

export type Position = { collateral: string; debt: string; collateralBalance: string; loanBalance: string; value: string | null; collateralDecimals: number; uiMultiplier: string | null };
export type Market = { blockNumber: string; price: string | null; stale: boolean; liquidity: string; borrowApy: number; lltv: string; policyLtv: string; loanCap: string; marketId: string; route: RouteInfo };
type Quote = { maxBorrow: string; blockers: string[] };
type Mode = "borrow" | "repay";

function parse(amount: string, decimals: number) {
  if (!amount) return 0n;
  if (!new RegExp(`^\\d{1,12}(\\.\\d{1,${decimals}})?$`).test(amount)) return null;
  return parseUnits(amount, decimals);
}
const toInput = (v: bigint, decimals: number) => (Number(v) / 10 ** decimals).toFixed(decimals).replace(/\.?0+$/, "");

/** One amount box, as in Morpho's own form: label, big number, value and balance, max. */
function Amount({ label, unit, decimals, value, onChange, worth, balance, max, disabled }: {
  label: string; unit: string; decimals: number; value: string; onChange: (v: string) => void;
  worth: string | null; balance: string; max: bigint | null; disabled?: boolean;
}) {
  const bad = parse(value, decimals) === null;
  const id = label.replace(/\W+/g, "-").toLowerCase();
  return (
    <div className={`rounded-2xl border bg-surface p-4 transition-colors focus-within:border-action ${bad ? "border-danger" : "border-line"} ${disabled ? "opacity-50" : ""}`}>
      <div className="flex items-center justify-between text-sm">
        <label htmlFor={id} className="text-muted">{label}</label>
        <span className="rounded-full bg-ground px-2 py-0.5 text-xs font-semibold">{unit}</span>
      </div>
      <input id={id} inputMode="decimal" autoComplete="off" disabled={disabled} placeholder="0.00" value={value}
        onChange={(e) => onChange(e.target.value.trim())} aria-invalid={bad}
        className="mt-1 w-full bg-transparent font-display text-4xl font-light tracking-tight outline-none placeholder:text-line" />
      <div className="mt-1 flex items-center justify-between gap-2 text-xs text-muted">
        <span>{bad ? <span className="text-danger">Use a number with up to {decimals} decimals</span> : worth ?? " "}</span>
        <span className="flex items-center gap-2">
          {balance}
          {max !== null && max > 0n && !disabled && (
            <button type="button" className="rounded-full border border-line px-2 py-0.5 font-semibold text-ink hover:border-ink" onClick={() => onChange(toInput(max, decimals))}>Max</button>
          )}
        </span>
      </div>
    </div>
  );
}

const NEXT: Record<string, [string, string, string]> = {
  supply: ["Collateral added.", "You can borrow against it now.", ""],
  borrow: ["USDC is in your Base wallet.", "Move it to Stellar to spend it", "/transfers"],
  repayPartial: ["Part of the loan is repaid.", "Your room to fall has grown.", ""],
  repayFull: ["Loan repaid in full.", "You can withdraw all your collateral.", ""],
  withdraw: ["Your collateral is back in your Base wallet.", "", ""],
};

export function LoanPanel({ evm, session, verified, market, position, limit, onDone }: {
  evm: `0x${string}` | null; session: Session | null | undefined; verified: boolean;
  market: Market | null; position: Position | null; limit: string | null; onDone: () => Promise<void>;
}) {
  const { openWallets } = useSession();
  const [mode, setMode] = useState<Mode>("borrow");
  const [first, setFirst] = useState("");   // supply (deSPXA) or repay (USDC)
  const [second, setSecond] = useState(""); // borrow (USDC) or withdraw (deSPXA)
  const [repayAll, setRepayAll] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [log, setLog] = useState<{ text: string; hash?: string; failed?: boolean }[]>([]);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const note = (text: string, hash?: string, failed?: boolean) => setLog((l) => [...l, { text, hash, failed }]);

  const route = market?.route;
  const sym = route?.symbol ?? "";
  const dec = route?.decimals ?? 18;
  const coll = (v: bigint) => tokens(v, dec, sym);
  const readOnly = !!route && route.state !== "ENABLED_WRITE";
  const price = market?.price ? BigInt(market.price) : null;
  const lltv = market ? BigInt(market.lltv) : 0n;
  const cap = market ? BigInt(market.policyLtv) : 0n;
  const c = position ? BigInt(position.collateral) : 0n;
  const d = position ? BigInt(position.debt) : 0n;
  const walletEq = position ? BigInt(position.collateralBalance) : 0n;
  const walletUsdc = position ? BigInt(position.loanBalance) : 0n;

  const borrowing = mode === "borrow";
  const a = parse(first, borrowing ? dec : 6);
  const b = parse(second, borrowing ? 6 : dec);

  const changes: Change[] = [];
  if (a !== null && b !== null) {
    if (borrowing) {
      if (a > 0n) changes.push({ action: "supply", amount: a });
      if (b > 0n) changes.push({ action: "borrow", amount: b });
    } else {
      if (repayAll && d > 0n) changes.push({ action: "repayFull", amount: 0n });
      else if (a > 0n) changes.push({ action: "repayPartial", amount: a });
      if (b > 0n) changes.push({ action: "withdraw", amount: b });
    }
  }

  // Server check of a borrow, including any collateral added in the same go.
  useEffect(() => {
    setQuote(null);
    if (!borrowing || !evm || !b || a === null || !route) return;
    let current = true;
    const t = setTimeout(() => api<Quote>(`/api/quote?route=${encodeURIComponent(route.routeId)}&owner=${evm}&amount=${second}&collateral=${first || "0"}`).then((q) => current && setQuote(q), () => {}), 350);
    return () => { current = false; clearTimeout(t); };
  }, [borrowing, evm, first, second, a, b, route]);
  // A different market starts a fresh form.
  useEffect(() => { setFirst(""); setSecond(""); setRepayAll(false); setDone(null); setLog([]); if (readOnly) setMode("repay"); }, [route?.routeId, readOnly]);

  const reset = (m: Mode) => { setMode(m); setFirst(""); setSecond(""); setRepayAll(false); setDone(null); setLog([]); };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setLog([]); setDone(null);
    try {
      // One action at a time: a borrow is prepared only after the collateral behind it is confirmed.
      for (const change of changes) {
        const amount = change.action === "repayFull" ? "" : change.action === "supply" || change.action === "withdraw" ? toInput(change.amount, dec) : toInput(change.amount, 6);
        const { calls } = await api<{ calls: PreparedCall[] }>("/api/calls", { route: route!.routeId, action: change.action, amount });
        for (const call of calls) {
          note(`${call.summary}: confirm in your wallet.`);
          await send(call, (hash) => note(`${call.summary}: sent.`, hash));
          note(`${call.summary}: confirmed.`);
        }
        setDone(change.action);
      }
      setFirst(""); setSecond(""); setRepayAll(false);
      await onDone();
    } catch (e) { note((e as Error).message.split("\n")[0]!, undefined, true); }
    finally { setBusy(false); }
  }

  // Preview of every step together.
  let next = { collateral: c, debt: d };
  for (const ch of changes) next = after(next.collateral, next.debt, ch);
  const now = price ? summarise(c, d, price, lltv, cap) : null;
  const then = price && changes.length ? summarise(next.collateral, next.debt, price, lltv, cap) : null;
  const over = then?.ltv != null && then.ltv > cap && (then.ltv > (now?.ltv ?? 0n));

  const per = price ? pricePerToken(price, false, dec) : null;
  const worthEq = (v: bigint | null) => (v && per ? `≈ ${usdc((v * per) / 10n ** BigInt(dec))}` : null);
  const label = borrowing
    ? (a && b ? "Supply and borrow" : a ? "Supply collateral" : b ? "Borrow USDC" : "Enter an amount")
    : (((repayAll && d > 0n) || a) && b ? "Repay and withdraw" : repayAll && d > 0n ? "Repay everything" : a ? "Repay" : b ? "Withdraw collateral" : "Enter an amount");
  const borrowMax = quote ? BigInt(quote.maxBorrow) : limit ? BigInt(limit) : null;
  const tooMuch = borrowing && !!b && borrowMax !== null && b > borrowMax && !a
    ? `You can borrow up to ${usdc(borrowMax)} right now.`
    : borrowing && !!a && a > walletEq ? `Your wallet holds ${coll(walletEq)}.`
    : !borrowing && !repayAll && !!a && a > walletUsdc ? `Your Base wallet holds ${usdc(walletUsdc)}.` : null;
  const blocked = !!quote?.blockers.length || !!tooMuch;
  const ltv = (s: typeof now) => (!s ? "–" : s.ltv === null ? "uncovered" : pct(s.ltv));
  const liq = (s: typeof now) => (!s || s.liquidationPrice === null ? "none" : usdc(pricePerToken(s.liquidationPrice, true, dec)));
  const room = (s: typeof now) => (!s || s.roomBps === null ? "no debt" : roomPct(s.roomBps));
  const rows: [React.ReactNode, string, string | null][] = [
    ["You owe", usdc(d), then ? usdc(next.debt) : null],
    ["Collateral", coll(c), then ? coll(next.collateral) : null],
    [<Term key="ltv" tip={TIPS.ltv}>Loan to value</Term>, ltv(now), then ? ltv(then) : null],
    [<Term key="liq" tip={TIPS.liquidation}>Sold below</Term>, liq(now), then ? liq(then) : null],
    ["Room to fall", room(now), then ? room(then) : null],
  ];

  return (
    <section className="rounded-[2rem] border border-line bg-ground/60 p-3 lg:sticky lg:top-24" aria-labelledby="manage">
      <div className="flex items-center justify-between px-3 pb-3 pt-2">
        <h2 id="manage" className="font-display text-xl font-medium">Your loan</h2>
        <div role="group" aria-label="Choose what to do" className="flex rounded-full bg-surface p-1 shadow-sm">
          {(["borrow", "repay"] as const).map((m) => (
            <button key={m} type="button" aria-pressed={mode === m} disabled={busy || (m === "borrow" && readOnly)} onClick={() => reset(m)}
              className={`min-h-9 rounded-full px-4 text-sm font-semibold capitalize transition-colors ${mode === m ? "bg-ink text-white" : "text-muted hover:text-ink"}`}>{m}</button>
          ))}
        </div>
      </div>

      {readOnly && <p className="mx-3 mb-2 rounded-xl bg-surface px-3 py-2 text-sm text-muted">{route?.note ?? "This market is read only."} You can still repay and withdraw here.</p>}
      <form key={mode} className="enter space-y-2" onSubmit={submit}>
        {borrowing ? (
          <>
            <Amount label="Add collateral (optional)" unit={sym} decimals={dec} value={first} onChange={setFirst}
              worth={worthEq(a)} balance={position ? `${coll(walletEq)} in wallet` : ""} max={position ? walletEq : null} />
            <Amount label="Borrow" unit="USDC" decimals={6} value={second} onChange={setSecond}
              worth={market ? `${(market.borrowApy * 100).toFixed(2)}% a year, variable` : null}
              balance={quote ? `up to ${usdc(quote.maxBorrow)}` : limit ? `up to ${usdc(limit)}` : ""} max={quote ? BigInt(quote.maxBorrow) : limit ? BigInt(limit) : null} />
          </>
        ) : (
          <>
            <Amount label="Repay" unit="USDC" decimals={6} value={repayAll ? "" : first} onChange={setFirst} disabled={repayAll}
              worth={position ? `${usdc(d)} owed` : null} balance={position ? `${usdc(walletUsdc)} in wallet` : ""} max={d < walletUsdc ? d : walletUsdc} />
            <label className="flex items-center gap-2 px-3 py-1 text-sm">
              <input type="checkbox" className="size-4 accent-action" checked={repayAll} disabled={busy || d === 0n} onChange={(e) => { setRepayAll(e.target.checked); setFirst(""); }} />
              Repay everything, interest included
            </label>
            <Amount label="Withdraw collateral (optional)" unit={sym} decimals={dec} value={second} onChange={setSecond}
              worth={worthEq(b)} balance={position ? `${coll(c)} supplied` : ""}
              max={price && position ? maxWithdraw(c, repayAll ? 0n : d - (a && a < d ? a : a ? d : 0n), price, cap) : null} />
          </>
        )}

        <div className="rounded-2xl bg-surface p-4">
          <table className="w-full text-sm">
            <caption className="sr-only">Your loan now{then ? " and after this change" : ""}</caption>
            <tbody>
              {rows.map(([k, x, y], i) => (
                <tr key={i}>
                  <th scope="row" className="py-1.5 pr-2 text-left font-normal text-muted">{k}</th>
                  <td className={`py-1.5 text-right ${y !== null && y !== x ? "text-muted line-through decoration-muted/50" : "font-medium"}`}>{x}</td>
                  {then && <td className="py-1.5 pl-2 text-right font-semibold">{y !== x && <span className="enter inline-block"><span className="mr-1 text-muted" aria-hidden="true">→</span>{y}</span>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
          {over && !tooMuch && <p className="enter mt-2 text-sm text-caution">This would take the loan past Equora's {pct(cap, 0)} limit, so it will be refused.</p>}
          {tooMuch && !quote?.blockers.length && <p className="enter mt-2 text-sm text-danger">{tooMuch}</p>}
          {quote?.blockers.map((x) => <p key={x} className="enter mt-2 text-sm text-danger">Not possible: {x}.</p>)}
        </div>

        <button className="btn btn-primary min-h-14 w-full text-base" disabled={busy || !verified || (borrowing && (!!session?.writeBlocked || readOnly)) || !changes.length || blocked || over}>
          {busy ? "Waiting for your wallet…" : label}
        </button>
      </form>

      <p className="px-3 pb-1 pt-3 text-sm text-muted">
        {!verified
          ? <><button type="button" className="font-semibold text-action underline" onClick={openWallets}>Sign in with both wallets</button> to make changes.</>
          : borrowing && session?.writeBlocked ? session.writeBlocked : "Your wallet shows each transaction before you confirm it."}
      </p>

      {log.length > 0 && (
        <ol className="mx-3 mb-2 mt-3 space-y-2 border-t border-line pt-3 text-sm" aria-live="polite">
          {log.map((l, i) => (
            <li key={i} className={`enter ${l.failed ? "text-danger" : ""}`}>
              {l.text} {l.hash && <a className="text-action underline" href={`https://basescan.org/tx/${l.hash}`} target="_blank" rel="noreferrer">View on Basescan</a>}
            </li>
          ))}
        </ol>
      )}
      {done && !busy && (
        <div className="enter m-2 rounded-2xl bg-room/10 p-4 text-sm" role="status">
          <p className="font-semibold text-room">{NEXT[done]![0]}</p>
          {NEXT[done]![1] && (NEXT[done]![2] ? <Link className="font-semibold text-action underline" href={NEXT[done]![2]}>{NEXT[done]![1]}</Link> : <p>{NEXT[done]![1]}</p>)}
        </div>
      )}
    </section>
  );
}
