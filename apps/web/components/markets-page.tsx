"use client";
import { Compare, useAllMarkets } from "./compare";
import { Reveal } from "./reveal";
import { Shell } from "./shell";
import { ChainDot } from "./token";

/** Every verified route on one page, with Aave-style totals above the table. */
export function MarketsPage() {
  const { base, solana } = useAllMarkets();
  const loaded = base !== null && solana !== null;
  const rates = [...(base ?? []).map((r) => r.market?.borrowApy), ...(solana ?? []).map((r) => r.snapshot?.usdc.borrowApy)].filter((x): x is number => typeof x === "number");
  const baseFree = (base ?? []).reduce((x, r) => x + (r.market ? Number(BigInt(r.market.liquidity)) : 0), 0) / 1e6;
  const solFree = Number(BigInt(solana?.find((r) => r.snapshot)?.snapshot?.usdc.available ?? "0")) / 1e6;
  const money = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : `$${Math.round(v).toLocaleString("en-US")}`);
  const stats: [string, string | null, React.ReactNode][] = [
    ["Markets", loaded ? String((base?.length ?? 0) + (solana?.length ?? 0)) : null, "verified routes"],
    ["Lowest rate", loaded && rates.length ? `${(Math.min(...rates) * 100).toFixed(2)}%` : null, "a year, variable"],
    ["Free on Base", loaded ? money(baseFree) : null, <span key="b" className="inline-flex items-center gap-1.5"><ChainDot chain="Base" className="size-1.5" />Morpho, four markets</span>],
    ["Free on Solana", loaded ? money(solFree) : null, <span key="s" className="inline-flex items-center gap-1.5"><ChainDot chain="Solana" className="size-1.5" />Kamino, one shared pool</span>],
  ];
  return (
    <Shell>
      <header>
        <p className="text-sm font-semibold text-muted">Markets</p>
        <h1 className="mt-2 text-4xl font-light tracking-tight sm:text-5xl">Borrow USDC against tokenized stocks</h1>
        <p className="mt-3 max-w-2xl text-muted">Every market Equora has verified, read live from Morpho on Base and Kamino on Solana. Compare, then borrow where it suits you.</p>
      </header>
      <dl className="mt-8 grid grid-cols-2 gap-x-6 gap-y-6 rounded-[2rem] border border-line bg-surface p-6 lg:grid-cols-4">
        {stats.map(([k, v, sub]) => (
          <div key={k}>
            <dt className="text-sm text-muted">{k}</dt>
            <dd className="mt-1 font-display text-3xl font-light tracking-tight">{v ?? <span className="skeleton inline-block h-8 w-24 rounded-lg align-middle text-ink" />}</dd>
            <dd className="text-xs text-muted">{sub}</dd>
          </div>
        ))}
      </dl>
      <Reveal className="mt-10" delay={0.1}><Compare base={base} solana={solana} heading={false} /></Reveal>
    </Shell>
  );
}
