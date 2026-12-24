"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { useSession } from "../lib/session";
import { Compare, marketRows, type Row, useAllMarkets } from "./compare";
import { Estimator } from "./estimator";
import { Mark, Nav } from "./shell";
import { HowItWorks } from "./how";
import { PageTransition } from "./page";
import { Reveal } from "./reveal";
import { Orbit } from "./orbit";
import { Term, TIPS } from "./term";
import { Ticker } from "./ticker";
import { ChainDot, TokenIcon, type ChainName } from "./token";

const money = (v: number, digits = 2) => v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

const TRUST = [
  ["Morpho", "Lending on Base"], ["Kamino", "Lending on Solana"], ["Circle CCTP", "Native USDC, burn and mint"], ["Stellar", "Where you spend"],
];

type Pick = { id: string; symbol: string; exposure: string; chain: ChainName; apy: number };

export function Login() {
  const { evm, stellar, session, verified, solana: solanaAddr, openWallets } = useSession();
  const { base, solana } = useAllMarkets();
  const router = useRouter();
  const loaded = base !== null && solana !== null;
  const rows = marketRows(base, solana);

  const picks: Pick[] = [
    ...(base ?? []).flatMap((r) => (r.market ? [{ id: r.route.routeId, symbol: r.route.symbol, exposure: r.route.exposure, chain: "Base" as const, apy: r.market.borrowApy * 100 }] : [])),
    ...(solana ?? []).flatMap((r) => (r.snapshot ? [{ id: r.route.routeId, symbol: r.route.symbol, exposure: r.route.exposure, chain: "Solana" as const, apy: r.snapshot.usdc.borrowApy * 100 }] : [])),
  ].sort((a, b) => a.apy - b.apy);
  const apy = loaded && picks.length ? money(picks[0].apy) : null;
  const markets = loaded ? String(picks.length) : null;
  // Kamino's tokens share one pool: count it once.
  const free = loaded
    ? money(((base ?? []).reduce((x, r) => x + (r.market ? Number(BigInt(r.market.liquidity)) : 0), 0) + Number(BigInt(solana?.find((r) => r.snapshot)?.snapshot?.usdc.available ?? "0"))) / 1e12, 1)
    : null;

  return (
    <PageTransition>
      {/* Night hero: one headline, one action, the product underneath. */}
      <div className="on-hero relative isolate overflow-hidden bg-[#050b1f] pt-3 text-white">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10">
          <div className="absolute left-1/2 top-[-18rem] h-[44rem] w-[70rem] -translate-x-1/2 rounded-full aurora bg-[radial-gradient(closest-side,rgb(0_82_255/0.55),transparent)]" />
          <div className="absolute bottom-[-10rem] left-[8%] h-[26rem] w-[26rem] rounded-full aurora [animation-delay:-6s] bg-[radial-gradient(closest-side,rgb(153_69_255/0.28),transparent)]" />
          <div className="absolute bottom-[-12rem] right-[6%] h-[28rem] w-[28rem] rounded-full aurora [animation-delay:-12s] bg-[radial-gradient(closest-side,rgb(20_241_149/0.16),transparent)]" />
          <div className="absolute inset-0 bg-[linear-gradient(rgb(255_255_255/0.05)_1px,transparent_1px),linear-gradient(90deg,rgb(255_255_255/0.05)_1px,transparent_1px)] bg-[size:64px_64px] [mask-image:radial-gradient(ellipse_at_top,black_20%,transparent_70%)]" />
        </div>
        <Nav dark />

        <section className="mx-auto grid max-w-6xl grid-cols-1 items-center gap-12 px-5 pb-16 pt-14 sm:pt-20 lg:grid-cols-[1.05fr_1fr] lg:gap-16">
          <div>
            <p className="rise inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-4 py-1.5 text-sm text-white/80">
              <ChainDot chain="Base" className="size-2" />Base
              <ChainDot chain="Solana" className="ml-1 size-2" />Solana
              <span aria-hidden="true" className="text-white/40">→</span>
              <span aria-hidden="true" className="size-2 rounded-full bg-white" />Stellar
            </p>
            <h1 className="rise mt-6 text-5xl font-light leading-[1.02] tracking-tight sm:text-7xl lg:text-[4.1rem]" style={{ animationDelay: "0.06s" }}>
              Borrow against your stocks.{" "}
              <span className="bg-[linear-gradient(90deg,#9fbcff,#ffffff_45%,#a6f4cd)] bg-clip-text text-transparent">Spend on Stellar.</span>
            </h1>
            <p className="rise mt-6 max-w-xl text-lg text-white/70 sm:text-xl" style={{ animationDelay: "0.12s" }}>
              Put tokenized stocks on Base or Solana up as collateral, borrow up to 35% of their value in USDC
              {apy && <> from <span className="text-white">{apy}% a year</span></>}, and spend it from your own Stellar wallet. You keep the exposure.
            </p>
            <div className="rise mt-9 flex flex-wrap gap-3" style={{ animationDelay: "0.18s" }}>
              {session ? (
                <Link href="/dashboard" className="btn min-h-12 bg-white px-7 text-ink hover:bg-white/90">Open your dashboard</Link>
              ) : (
                <button type="button" onClick={openWallets} aria-haspopup="dialog" className="btn min-h-12 bg-white px-7 text-ink hover:bg-white/90">Connect wallets</button>
              )}
              <Link href="/markets" className="btn min-h-12 border border-white/25 px-7 text-white hover:bg-white/10">Compare markets</Link>
            </div>
            <p className="rise mt-4 text-sm text-white/50" style={{ animationDelay: "0.22s" }}>No email, no password. {verified ? "You're signed in." : "One wallet on Base, one on Stellar; Solana whenever you like."}</p>
          </div>

          <div className="rise relative mx-auto w-full max-w-md" style={{ animationDelay: "0.24s" }}>
            <Bubbles rows={rows} />
            <Estimator rows={loaded ? rows : null} signedIn={!!session} onConnect={openWallets} onOpen={(href) => router.push(href)} />
          </div>
        </section>

        {/* Live totals and what Equora is built on, as one strip along the bottom of the hero. */}
        <div className="border-t border-white/10 bg-white/[0.02]">
          <div className="mx-auto grid max-w-6xl gap-y-6 px-5 py-8 lg:grid-cols-[1fr_auto] lg:items-center lg:gap-x-16">
            <dl className="grid grid-cols-3 gap-6">
              {[
                ["Markets", markets, "on two chains"],
                [<Term key="r" tip={TIPS.rate}>Rates from</Term>, apy && `${apy}%`, "a year, variable"],
                [<Term key="l" tip={TIPS.liquidity}>Free to borrow</Term>, free && `$${free}M`, "USDC across pools"],
              ].map(([k, v, unit], i) => (
                <div key={i}>
                  <dt className="text-sm text-white/55">{k}</dt>
                  <dd className="mt-1 whitespace-nowrap font-display text-2xl font-light tracking-tight sm:text-3xl"><Ticker value={v as string | null} /></dd>
                  <dd className="text-xs text-white/45">{unit}</dd>
                </div>
              ))}
            </dl>
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-white/40">Built on</p>
              <ul className="mt-3 flex flex-wrap gap-x-8 gap-y-2" aria-label="Built on">
                {TRUST.map(([name, what]) => (
                  <li key={name} title={what} className="font-display text-xl font-semibold text-white/75 transition-colors hover:text-white">{name}</li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      </div>

      <main className="mx-auto max-w-6xl px-5 pb-16">
        <p className="mt-10 text-center text-sm text-muted">Equora lends nothing and holds nothing. You sign every step from your own wallets.</p>

        <Reveal className="mt-20"><Compare base={base} solana={solana} limit={6} /></Reveal>

        <section className="on-hero relative isolate mt-20 overflow-hidden rounded-[2rem] bg-[#050b1f] text-white" aria-labelledby="how">
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10">
            <div className="absolute right-[-10rem] top-[-12rem] h-[36rem] w-[36rem] rounded-full bg-[radial-gradient(closest-side,rgb(0_82_255/0.45),transparent)]" />
            <div className="absolute bottom-[-14rem] left-[-8rem] h-[30rem] w-[30rem] rounded-full bg-[radial-gradient(closest-side,rgb(153_69_255/0.22),transparent)]" />
          </div>
          <div className="p-7 sm:p-10">
            <Reveal className="grid items-center gap-8 md:grid-cols-[1fr_1.15fr]">
              <div>
                <p className="text-sm font-semibold text-white/60">How it works</p>
                <h2 id="how" className="mt-2 text-3xl font-light tracking-tight sm:text-4xl">Four steps, each one signed by you</h2>
                <p className="mt-4 max-w-md text-white/65">Your stocks stay with the lending protocol, your USDC moves by Circle&apos;s own bridge, and nothing happens until your wallet approves it.</p>
              </div>
              <div className="mx-auto w-full max-w-lg"><Orbit base={!!evm} solana={!!solanaAddr} stellar={!!stellar} linked={verified} /></div>
            </Reveal>
            <div className="mt-10"><HowItWorks picks={loaded ? picks : null} /></div>
          </div>
          <p className="border-t border-white/10 px-7 py-4 text-sm text-white/55 sm:px-10">
            Your collateral stays with Morpho on Base or Kamino on Solana. Each loan is separate: if its collateral falls far enough that the loan reaches that market&apos;s limit, the protocol sells collateral to repay it.
          </p>
        </section>
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-8 text-sm text-muted">
          <Mark />
          <nav aria-label="Footer" className="flex flex-wrap gap-5">
            <Link href="/markets" className="hover:text-ink">Markets</Link>
            <Link href="/dashboard" className="hover:text-ink">Base</Link>
            <Link href="/solana" className="hover:text-ink">Solana</Link>
            <Link href="/transfers" className="hover:text-ink">Transfers</Link>
          </nav>
          <p>Mainnet pilot. Not financial advice.</p>
        </div>
      </footer>
    </PageTransition>
  );
}

// Fixed spots around the calculator; each bubble drifts on its own clock. Wide screens only.
const SPOTS = [
  { at: "-left-24 top-6", size: 56, dur: 9, dx: "12px", dy: "-18px" },
  { at: "-left-32 top-1/2", size: 40, dur: 11, dx: "-10px", dy: "14px", soft: true },
  { at: "-left-16 bottom-10", size: 48, dur: 8, dx: "14px", dy: "10px" },
  { at: "-right-20 top-0", size: 44, dur: 10, dx: "-12px", dy: "16px", soft: true },
  { at: "-right-28 top-[42%]", size: 60, dur: 12, dx: "10px", dy: "-14px" },
  { at: "-right-14 bottom-4", size: 38, dur: 9.5, dx: "-8px", dy: "-12px", soft: true },
];

function Bubbles({ rows }: { rows: Row[] }) {
  const seen = new Set<string>();
  const unique = rows.filter((r) => r.price && !seen.has(r.exposure) && seen.add(r.exposure));
  return (
    <div aria-hidden="true" className="pointer-events-none absolute inset-0 hidden lg:block">
      {SPOTS.slice(0, unique.length).map((s, i) => (
        <span key={i} className={`bubble absolute ${s.at} ${s.soft ? "opacity-50 blur-[1.5px]" : "drop-shadow-[0_12px_24px_rgb(0_0_0/0.45)]"}`}
          style={{ "--dur": `${s.dur}s`, "--dx": s.dx, "--dy": s.dy } as React.CSSProperties}>
          <span className="block rounded-full ring-4 ring-white/10">
            <TokenIcon symbol={unique[i].symbol} exposure={unique[i].exposure} size={s.size} />
          </span>
        </span>
      ))}
    </div>
  );
}
