"use client";
import { useState } from "react";
import { BPS, pricePerToken, stress, summarise } from "../../../packages/risk/src/scenario";
import { pct, roomPct, usdc } from "../lib/format";

// Peak-to-trough falls of the S&P 500 index. Single stocks get round numbers instead: their history is their own.
const INDEX_HISTORY: readonly (readonly [string, number])[] = [["2022 bear market", 25], ["2020 crash", 34], ["2008 crisis", 57]];
const ROUND: readonly (readonly [string, number])[] = [["A 10% fall", 10], ["A 25% fall", 25], ["A 50% fall", 50]];

type Props = { collateral: bigint; debt: bigint; price: bigint; lltv: bigint; policyLtv: bigint; symbol: string; decimals: number; index: boolean };

/** How far the collateral can fall before liquidation, with a what-if slider. Every figure is computed, none is advice. */
export function Runway({ collateral, debt, price, lltv, policyLtv, symbol, decimals, index }: Props) {
  const HISTORY = index ? INDEX_HISTORY : ROUND;
  const [drop, setDrop] = useState(0);
  const now = summarise(collateral, debt, price, lltv, policyLtv);
  const what = drop > 0 ? stress(collateral, debt, price, lltv, policyLtv, BigInt(drop) * 100n) : null;
  const liqAt = now.liquidationPrice === null ? 0 : Math.min(Number((now.liquidationPrice * 10_000n) / price) / 100, 100);
  const fallen = 100 - drop;
  const per = (p: bigint, up = false) => usdc(pricePerToken(p, up, decimals));

  return (
    <section className="on-hero overflow-hidden rounded-[2rem] bg-hero p-6 text-white sm:p-8" aria-labelledby="runway-title">
      <h2 id="runway-title" className="text-sm font-semibold text-hero-muted">Room to fall</h2>
      {debt === 0n ? (
        <p className="mt-3 max-w-xl font-display text-3xl font-light leading-tight tracking-tight sm:text-4xl">Nothing borrowed, so no fall in price can liquidate you.</p>
      ) : now.liquidatable ? (
        <p className="mt-3 max-w-xl font-display text-3xl font-light leading-tight tracking-tight text-danger-hero sm:text-4xl">Your collateral can be sold now. Repay or add {symbol}.</p>
      ) : (
        <>
          <p className="mt-3 max-w-2xl font-display text-3xl font-light leading-tight tracking-tight sm:text-5xl">
            {symbol} can fall {roomPct(now.roomBps!)} before your collateral is sold.
          </p>
          <p className="mt-3 text-hero-muted">That is a price of {per(now.liquidationPrice!, true)}, against {per(price)} now.</p>
        </>
      )}

      <div className="relative mt-10 select-none">
        <div className="relative h-16 overflow-hidden rounded-2xl bg-hero-2">
          <div className="absolute inset-y-0 left-0 bg-[repeating-linear-gradient(135deg,rgb(255_224_219/0.45)_0_6px,transparent_6px_12px)]" style={{ width: `${liqAt}%` }} />
          <div className="absolute inset-y-0 right-0 bg-room-hero/20" style={{ left: `${liqAt}%` }} />
          {drop > 0 && <div className="absolute inset-y-0 right-0 bg-white/10" style={{ left: `${fallen}%` }} />}
          {liqAt > 0 && <div className="absolute inset-y-0 w-0.5 bg-danger-hero" style={{ left: `${liqAt}%` }} />}
        </div>
        {/* The native slider takes input; the handle is drawn at the exact price so it matches the axis. */}
        <input type="range" min={0} max={100} step={1} value={fallen} onChange={(e) => setDrop(Math.min(90, 100 - Number(e.target.value)))}
          className="peer absolute inset-x-0 top-0 h-16 w-full cursor-grab opacity-0"
          aria-label={`Try a fall in the ${symbol} price`} aria-valuetext={drop ? `${symbol} falls ${drop}%` : "today's price"} />
        <span aria-hidden="true" className="pointer-events-none absolute top-8 size-7 -translate-1/2 rounded-full border-4 border-hero bg-hero-accent shadow-[0_0_0_2px_var(--color-hero-accent)] transition-[left] duration-150 peer-focus-visible:shadow-[0_0_0_2px_var(--color-hero-accent),0_0_0_8px_rgb(255_255_255/0.4)] motion-reduce:transition-none" style={{ left: `calc(${fallen}% + ${((50 - fallen) / 50) * 14}px)` }} />
        <div className="relative mt-3 h-10 text-xs sm:text-sm">
          <span className="absolute left-0 text-hero-muted">0 USDC</span>
          {liqAt > 8 && liqAt < 88 && <span className="absolute -translate-x-1/2 whitespace-nowrap rounded-full bg-danger-hero px-2.5 py-1 text-center font-semibold text-danger" style={{ left: `${liqAt}%` }}>sold below {per(now.liquidationPrice!, true)}</span>}
          <span className="absolute right-0 text-right text-hero-muted">today<br />{per(price)}</span>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <span className="mr-1 text-sm text-hero-muted">Try a fall like</span>
        {HISTORY.map(([name, fall]) => (
          <button key={name} type="button" aria-pressed={drop === fall} onClick={() => setDrop(drop === fall ? 0 : fall)}
            className={`rounded-full border px-3 py-1.5 text-sm font-medium transition-colors ${drop === fall ? "border-hero-accent bg-hero-accent text-hero" : "border-white/20 hover:border-white/60"}`}>
            {name}, −{fall}%
          </button>
        ))}
      </div>

      <div aria-live="polite" className="mt-5 min-h-14 border-t border-white/15 pt-4">
        {!what ? <p className="text-hero-muted">Drag the gold handle to see what a fall would do to your loan.</p>
          : debt === 0n ? <p key={drop} className="enter">If {symbol} fell {drop}% to {per(what.price)}, your collateral would be worth {usdc(what.value)}. You owe nothing, so nothing would be sold.</p>
          : what.liquidatable ? (
            <p key={drop} className="enter">
              <strong className="text-danger-hero">If {symbol} fell {drop}% to {per(what.price)}, your collateral could be sold.</strong>{" "}
              Repaying {usdc(what.repayToSurvive)} now would keep you clear of that fall.
            </p>
          ) : (
            <p key={drop} className="enter">
              If {symbol} fell {drop}% to {per(what.price)}, your collateral would not be sold yet. The loan would be {what.ltv === null ? "uncovered" : pct(what.ltv)} of its value,{" "}
              {what.roomBps! < 1000n
                ? <strong className="text-danger-hero">only {roomPct(what.roomBps!)} from being sold.</strong>
                : <>with {roomPct(what.roomBps!)} more room to fall.</>}
            </p>
          )}
      </div>
    </section>
  );
}
