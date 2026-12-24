"use client";
import { formatUnits } from "viem";
import { pricePerToken } from "../../../packages/risk/src/scenario";
import { pct, usdc } from "../lib/format";
import { TokenIcon } from "./token";

export type RouteInfo = {
  routeId: string; marketId: string; morpho: string; state: string; note: string | null;
  symbol: string; name: string; decimals: number; b20: boolean; exposure: string;
};
export type MarketRow = {
  route: RouteInfo;
  market: { price: string | null; borrowApy: number; liquidity: string; lltv: string; stale: boolean } | null;
  position: { collateral: string; debt: string; collateralBalance: string } | null;
  error?: string;
};

const short = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 0 });

/** Choose which collateral to borrow against. Each card is one verified Morpho market on Base. */
export function MarketPicker({ rows, selected, onSelect }: { rows: MarketRow[] | null; selected: string; onSelect: (routeId: string) => void }) {
  if (!rows) return (
    <div className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4" role="status">
      <span className="sr-only">Loading markets</span>
      {[0, 1, 2, 3].map((i) => <div key={i} aria-hidden="true" className="skeleton h-[7.5rem] rounded-2xl text-ink" />)}
    </div>
  );
  return (
    <div className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4" role="radiogroup" aria-label="Collateral to borrow against">
      {rows.map(({ route: r, market: m, position: p, error }) => {
        const on = r.routeId === selected;
        const readOnly = r.state !== "ENABLED_WRITE";
        const mine = p && (BigInt(p.debt) > 0n || BigInt(p.collateral) > 0n);
        const held = p && BigInt(p.collateralBalance) > 0n;
        return (
          <button key={r.routeId} type="button" role="radio" aria-checked={on} onClick={() => onSelect(r.routeId)}
            className={`group relative rounded-2xl border p-4 text-left transition-colors ${on ? "border-action bg-surface shadow-[0_0_0_1px_var(--color-action)]" : "border-line bg-surface/60 hover:border-ink/30 hover:bg-surface"}`}>
            <span className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2.5"><TokenIcon symbol={r.symbol} exposure={r.exposure} chain="Base" size={30} /><span className="font-display text-lg font-semibold">{r.symbol}</span></span>
              {readOnly
                ? <span className="rounded-full bg-ground px-2 py-0.5 text-xs font-semibold text-muted">Read only</span>
                : mine ? <span className="rounded-full bg-action/10 px-2 py-0.5 text-xs font-semibold text-action">Your loan</span>
                : held ? <span className="rounded-full bg-room/10 px-2 py-0.5 text-xs font-semibold text-room">In wallet</span> : null}
            </span>
            <span className="block text-sm text-muted">{r.exposure}</span>
            {m ? (
              <span className="mt-2 block text-sm">
                <span className="font-semibold">{m.price ? usdc(pricePerToken(BigInt(m.price), false, r.decimals)) : "No price"}</span>
                <span className="block text-xs text-muted">{(m.borrowApy * 100).toFixed(2)}% rate · {short(BigInt(m.liquidity))} free · sold at {pct(m.lltv, 1).replace(".0%", "%")}</span>
              </span>
            ) : <span className="mt-2 block text-xs text-danger">{error ? "Could not read this market" : ""}</span>}
          </button>
        );
      })}
    </div>
  );
}
