"use client";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { pricePerToken } from "../../../packages/risk/src/scenario";
import { api } from "../lib/api";
import type { MarketRow } from "./markets";
import { ChainDot, TokenIcon } from "./token";

export type KaminoRow = {
  route: { routeId: string; symbol: string; exposure: string; state: string };
  snapshot: { collateral: { price: string; priceAgeSeconds: number; liquidationPct: number }; usdc: { available: string; borrowApy: number } } | null;
};
/** One row per verified route, whatever the chain, in the same units. */
export type Row = {
  id: string; symbol: string; exposure: string; chain: "Base" | "Solana"; protocol: "Morpho" | "Kamino";
  price: number | null; apy: number | null; soldAt: number | null; free: number | null; live: boolean; href: string;
};
/** Both chains' markets in the same units, unsorted. Shared by the table and the landing calculator. */
export function marketRows(base: MarketRow[] | null, solana: KaminoRow[] | null): Row[] {
  const out: Row[] = [];
  for (const { route: r, market: m } of base ?? []) out.push({
    id: r.routeId, symbol: r.symbol, exposure: r.exposure, chain: "Base", protocol: "Morpho",
    price: m?.price ? Number(pricePerToken(BigInt(m.price), false, r.decimals)) / 1e6 : null,
    apy: m ? m.borrowApy * 100 : null, soldAt: m ? Number(BigInt(m.lltv) / 10n ** 14n) / 100 : null,
    free: m ? Number(BigInt(m.liquidity)) / 1e6 : null, live: r.state === "ENABLED_WRITE", href: `/dashboard?market=${r.symbol}`,
  });
  for (const { route: r, snapshot: s } of solana ?? []) out.push({
    id: r.routeId, symbol: r.symbol, exposure: r.exposure, chain: "Solana", protocol: "Kamino",
    price: s ? Number(s.collateral.price) : null, apy: s ? s.usdc.borrowApy * 100 : null, soldAt: s?.collateral.liquidationPct ?? null,
    free: s ? Number(BigInt(s.usdc.available)) / 1e6 : null, live: r.state === "ENABLED_WRITE", href: "/solana",
  });
  return out;
}

type Sort = "apy" | "soldAt" | "free";

const usd = (v: number, digits = 2) => `$${v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const big = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}k` : v.toFixed(0));

/**
 * Every verified market side by side: Morpho on Base and Kamino on Solana. Read live; the figures are each
 * protocol's own. Equora applies the same 35% cap everywhere; "sold at" is where each protocol liquidates.
 */
export function useAllMarkets() {
  const [base, setBase] = useState<MarketRow[] | null>(null);
  const [solana, setSolana] = useState<KaminoRow[] | null>(null);
  useEffect(() => {
    api<MarketRow[]>("/api/markets").then(setBase, () => setBase([]));
    api<KaminoRow[]>("/api/kamino").then(setSolana, () => setSolana([]));
  }, []);
  return { base, solana };
}

/** `limit` shows the first rows only, with a link to the full list (the landing page uses it). */
export function Compare({ base, solana, limit, heading = true }: { base: MarketRow[] | null; solana: KaminoRow[] | null; limit?: number; heading?: boolean }) {
  const [chain, setChain] = useState<"All" | "Base" | "Solana">("All");
  const [sort, setSort] = useState<Sort>("apy");
  const [query, setQuery] = useState("");

  const rows = useMemo(() => {
    const out = marketRows(base, solana);
    const key = (x: Row) => x[sort] ?? (sort === "apy" ? Infinity : -Infinity);
    const q = query.trim().toLowerCase();
    return out.filter((x) => (chain === "All" || x.chain === chain) && (!q || `${x.symbol} ${x.exposure}`.toLowerCase().includes(q)))
      .sort((a, b) => (sort === "apy" ? key(a) - key(b) : key(b) - key(a)));
  }, [base, solana, chain, sort, query]);
  const shown = limit ? rows.slice(0, limit) : rows;
  const loading = base === null || solana === null;

  const header = (k: Sort, text: string) => (
    <th scope="col" className="py-3 text-right font-normal" aria-sort={sort === k ? (k === "apy" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => setSort(k)} className={`inline-flex items-center gap-1 ${sort === k ? "font-semibold text-ink" : "hover:text-ink"}`}>
        {text}<span aria-hidden="true" className={sort === k ? "" : "opacity-0"}>{k === "apy" ? "↑" : "↓"}</span>
      </button>
    </th>
  );

  return (
    <section aria-labelledby={heading ? "compare" : undefined} aria-label={heading ? undefined : "Markets"}>
      <div className="flex flex-wrap items-end justify-between gap-4">
        {heading && (
          <div>
            <h2 id="compare" className="text-3xl font-light tracking-tight sm:text-4xl">Compare every market</h2>
            <p className="mt-2 max-w-2xl text-muted">Tokenized stocks you can borrow USDC against, on Base and on Solana. Live from each protocol; Equora lends nothing itself.</p>
          </div>
        )}
        {!limit && (
          <label className="relative min-w-[14rem] flex-1 sm:max-w-xs">
            <span className="sr-only">Search markets</span>
            <svg viewBox="0 0 20 20" aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted"><path d="M8.5 3a5.5 5.5 0 1 0 3.4 9.8l3.6 3.7 1.1-1.1-3.7-3.6A5.5 5.5 0 0 0 8.5 3Zm0 1.5a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z" fill="currentColor" /></svg>
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search Apple, NVDA, S&P…"
              className="min-h-11 w-full rounded-full border border-line bg-surface pl-10 pr-4 text-sm outline-none focus:border-action" />
          </label>
        )}
        <div role="group" aria-label="Chain" className="flex rounded-full bg-surface p-1 shadow-sm">
          {(["All", "Base", "Solana"] as const).map((c) => (
            <button key={c} type="button" aria-pressed={chain === c} onClick={() => setChain(c)}
              className={`inline-flex min-h-9 items-center gap-2 rounded-full px-4 text-sm font-semibold transition-colors ${chain === c ? "bg-ink text-white" : "text-muted hover:text-ink"}`}>
              {c !== "All" && <ChainDot chain={c} className="size-1.5" />}{c}
            </button>
          ))}
        </div>
      </div>

      <div className="mt-6 overflow-x-auto rounded-[2rem] border border-line bg-surface px-6">
        <table className="w-full min-w-[44rem] text-sm">
          <caption className="sr-only">Borrowing markets for tokenized stocks, sorted by {sort === "apy" ? "lowest rate" : sort === "soldAt" ? "highest liquidation threshold" : "most USDC available"}</caption>
          <thead className="border-b border-line text-left text-muted">
            <tr>
              <th scope="col" className="py-3 font-normal">Collateral</th>
              <th scope="col" className="py-3 font-normal">Where</th>
              <th scope="col" className="py-3 text-right font-normal">Price</th>
              {header("apy", "Borrow rate")}
              {header("soldAt", "Sold at")}
              {header("free", "USDC free")}
              <th scope="col" className="py-3 text-right font-normal"><span className="sr-only">Status</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {loading ? Array.from({ length: 6 }, (_, i) => (
              <tr key={i}><td colSpan={7} className="py-3.5"><div className="skeleton h-8 rounded-lg text-ink" aria-hidden="true" /></td></tr>
            )) : shown.length === 0 ? (
              <tr><td colSpan={7} className="py-10 text-center text-muted">No market matches “{query}”.</td></tr>
            ) : shown.map((r) => (
              <tr key={r.id} className="enter transition-colors hover:bg-ground/60">
                <td className="py-3">
                  <Link href={r.href} className="flex items-center gap-3">
                    <TokenIcon symbol={r.symbol} exposure={r.exposure} chain={r.chain} size={34} />
                    <span><span className="block font-semibold">{r.symbol}</span><span className="block text-xs text-muted">{r.exposure}</span></span>
                  </Link>
                </td>
                <td className="py-3">{r.protocol} <span className="text-muted">on {r.chain}</span></td>
                <td className="py-3 text-right">{r.price === null ? "–" : usd(r.price)}</td>
                <td className="py-3 text-right font-medium">{r.apy === null ? "–" : `${r.apy.toFixed(2)}%`}</td>
                <td className="py-3 text-right">{r.soldAt === null ? "–" : `${r.soldAt.toFixed(r.soldAt % 1 ? 1 : 0)}%`}</td>
                <td className="py-3 text-right">{r.free === null ? "–" : big(r.free)}</td>
                <td className="py-3 text-right">
                  <Link href={r.href} className={`rounded-full px-2.5 py-1 text-xs font-semibold ${r.live ? "bg-action/10 text-action hover:bg-action/20" : "bg-ground text-muted hover:text-ink"}`}>
                    {r.live ? "Borrow" : "View"}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {limit && rows.length > limit && (
        <Link href="/markets" className="mt-4 inline-flex items-center gap-2 text-sm font-semibold text-action hover:underline">See all {rows.length} markets <span aria-hidden="true">→</span></Link>
      )}
      <p className="mt-3 text-xs text-muted">
        Rates are variable and move with each pool. "Sold at" is the loan-to-value where the protocol liquidates; Equora stops you at 35%, well before it.
        Kamino's nine tokens share one USDC pool. "View" markets are read only in Equora for now.
      </p>
    </section>
  );
}
