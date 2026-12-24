"use client";
import type { ReactNode } from "react";
import { Reveal } from "./reveal";
import { TokenIcon, type ChainName } from "./token";

export type HowPick = { id: string; symbol: string; exposure: string; chain: ChainName; apy: number };

/**
 * "How it works" as a bento: every step shows a small piece of the real product instead of a paragraph.
 * Step one reads the live cheapest markets; the rest are illustrations, labelled as such by their copy.
 */
export function HowItWorks({ picks }: { picks: HowPick[] | null }) {
  return (
    <ol className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
      <Card n={1} title="Pick a market" body="Tokenized S&P 500, Apple, NVIDIA, Tesla and more, on Morpho (Base) or Kamino (Solana). Compare rates first." className="lg:col-span-5">
        <Markets picks={picks} />
      </Card>
      <Card n={2} title="Borrow USDC" body="Up to 35% of your collateral's value, at a variable rate. You keep the exposure and can repay any time." className="lg:col-span-7">
        <Meter />
      </Card>
      <Card n={3} title="Move it to Stellar" body="Circle's CCTP burns native USDC on Base or Solana and mints the same amount to your own Stellar wallet." className="lg:col-span-7">
        <Bridge />
      </Card>
      <Card n={4} title="Spend, then bring it back" body="Pay from Stellar, send USDC back to the chain it came from, repay and take your shares back." className="lg:col-span-5">
        <Spend />
      </Card>
    </ol>
  );
}

function Card({ n, title, body, className, children }: { n: number; title: string; body: string; className: string; children: ReactNode }) {
  return (
    <Reveal as="li" delay={(n - 1) * 0.08} className={`group relative flex flex-col overflow-hidden rounded-[1.5rem] border border-white/10 bg-[linear-gradient(180deg,rgb(255_255_255/0.07),rgb(255_255_255/0.02))] transition-colors hover:border-white/20 ${className}`}>
      <div aria-hidden="true" className="relative flex h-52 items-center justify-center overflow-hidden px-6 pt-6">
        <div className="absolute inset-x-10 top-0 h-px bg-[linear-gradient(90deg,transparent,rgb(255_255_255/0.35),transparent)]" />
        {children}
      </div>
      <div className="mt-auto p-6 pt-4">
        <p className="flex items-center gap-3 font-semibold">
          <span className="grid size-6 place-items-center rounded-full bg-white/10 font-display text-xs text-white/80">{n}</span>{title}
        </p>
        <p className="mt-2 text-sm leading-relaxed text-white/60">{body}</p>
      </div>
    </Reveal>
  );
}

function Markets({ picks }: { picks: HowPick[] | null }) {
  const rows = picks?.slice(0, 3) ?? [];
  return (
    <div className="w-full max-w-xs space-y-2">
      {(rows.length ? rows : [null, null, null]).map((p, i) => (
        <div key={p?.id ?? i} style={{ animationDelay: `${i * 0.12}s` }}
          className={`how-float flex items-center gap-3 rounded-2xl px-3 py-2.5 backdrop-blur ${i === 0 ? "bg-white text-ink shadow-[0_12px_40px_-10px_rgb(0_82_255/0.7)]" : "bg-white/[0.06] text-white/80"}`}>
          {p ? <TokenIcon symbol={p.symbol} exposure={p.exposure} chain={p.chain} size={28} /> : <span className="size-7 rounded-full bg-white/10" />}
          <span className="flex-1 text-sm font-semibold">{p?.symbol ?? <span className="inline-block h-3 w-16 rounded bg-white/10 align-middle" />}</span>
          {i === 0 && p && <span className="rounded-full bg-room/10 px-2 py-0.5 text-[10px] font-semibold text-room">Lowest</span>}
          <span className="font-display text-sm">{p ? `${p.apy.toFixed(2)}%` : ""}</span>
        </div>
      ))}
    </div>
  );
}

function Meter() {
  return (
    <div className="w-full max-w-md">
      <div className="flex items-end justify-between">
        <div>
          <p className="text-xs text-white/50">Collateral</p>
          <p className="font-display text-2xl">$1,000</p>
        </div>
        <div className="text-right">
          <p className="text-xs text-white/50">You can borrow</p>
          <p className="font-display text-2xl text-[#a6f4cd]">$350 <span className="text-sm text-white/50">USDC</span></p>
        </div>
      </div>
      <div className="relative mt-5 h-3 rounded-full bg-white/10">
        <div className="how-fill absolute inset-y-0 left-0 w-[35%] rounded-full bg-[linear-gradient(90deg,#2f6bff,#7fa6ff)] shadow-[0_0_20px_rgb(47_107_255/0.8)]" />
        <div className="absolute inset-y-0 left-[62.5%] right-0 rounded-r-full bg-[repeating-linear-gradient(135deg,rgb(255_120_110/0.35)_0_4px,transparent_4px_8px)]" />
        <span className="absolute -top-1 left-[35%] h-5 w-0.5 -translate-x-1/2 rounded bg-white" />
      </div>
      <div className="relative mt-2 h-4 text-[11px] text-white/50">
        <span className="absolute left-[35%] -translate-x-1/2 font-semibold text-white">35% Equora limit</span>
        <span className="absolute left-[62.5%] whitespace-nowrap">Protocol sells from here</span>
      </div>
    </div>
  );
}

function Bridge() {
  return (
    <div className="w-full max-w-md">
      <div className="flex items-center justify-between gap-2">
        <Node label="Base or Solana" sub="Burn" ring="bg-[linear-gradient(135deg,#0052ff,#9945ff_60%,#14f195)]" glyph={<svg viewBox="0 0 24 24" className="size-6 text-[#ffb36b]"><path d="M12 2.5c.6 3.2 4.8 5.6 4.8 10.2A4.8 4.8 0 0 1 12 17.5a4.8 4.8 0 0 1-4.8-4.8c0-2 1-3.4 2-4.5.2 1.6 1 2.6 2 2.9-.6-3 .3-6 .8-8.6Z" fill="currentColor" /></svg>} />
        <div className="relative mx-1 h-20 flex-1">
          <div className="absolute inset-x-0 top-1/2 border-t border-dashed border-white/25" />
          <span className="how-travel absolute top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-full bg-white text-[11px] font-bold text-action shadow-[0_0_24px_rgb(127_166_255/0.9)]">$</span>
          <span className="absolute inset-x-0 top-[calc(50%+1.1rem)] text-center text-[11px] leading-tight text-white/50">Circle CCTP<br />native USDC</span>
        </div>
        <Node label="Stellar" sub="Mint" ring="bg-white" glyph={<svg viewBox="0 0 24 24" className="size-6"><path d="M12 1.5 14.6 9.4 22.5 12l-7.9 2.6L12 22.5l-2.6-7.9L1.5 12l7.9-2.6Z" fill="currentColor" /></svg>} dark />
      </div>
    </div>
  );
}

function Node({ label, sub, ring, glyph, dark = false }: { label: string; sub: string; ring: string; glyph: ReactNode; dark?: boolean }) {
  return (
    <div className="flex w-24 flex-col items-center text-center">
      <span className={`grid size-14 place-items-center rounded-2xl p-[1.5px] ${ring}`}>
        <span className={`grid size-full place-items-center rounded-[0.9rem] text-xl ${dark ? "bg-white text-ink" : "bg-[#0b1430]"}`}>{glyph}</span>
      </span>
      <span className="mt-2 text-xs font-semibold">{label}</span>
      <span className="text-[11px] text-white/50">{sub}</span>
    </div>
  );
}

function Spend() {
  return (
    <div className="relative w-full max-w-[15rem]">
      <div className="how-float rounded-2xl bg-white p-4 text-ink shadow-[0_20px_50px_-15px_rgb(0_0_0/0.6)]">
        <div className="flex items-center gap-3">
          <span className="grid size-9 place-items-center rounded-full bg-room text-white">
            <svg viewBox="0 0 20 20" className="size-4"><path d="m4 10.5 4 4 8-9" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </span>
          <div>
            <p className="text-xs text-muted">Paid from Stellar</p>
            <p className="font-display text-lg font-semibold">25.00 USDC</p>
          </div>
        </div>
      </div>
      <div className="how-float mt-2 ml-8 flex items-center gap-2 rounded-2xl bg-white/[0.08] px-3 py-2.5 text-xs text-white/80 backdrop-blur" style={{ animationDelay: "0.3s" }}>
        <svg viewBox="0 0 20 20" className="size-4 shrink-0 text-[#7fa6ff]"><path d="M15 6H7a3 3 0 0 0 0 6h8m0 0-3-3m3 3-3 3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
        Back to Base, repay, shares returned
      </div>
    </div>
  );
}
