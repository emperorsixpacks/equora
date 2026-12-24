"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { pricePerToken } from "../../../packages/risk/src/scenario";
import { api } from "../lib/api";
import { pct } from "../lib/format";
import { useSession } from "../lib/session";
import { Nav } from "./shell";
import { Orbit } from "./orbit";
import { Term, TIPS } from "./term";
import { Ticker } from "./ticker";
import { WalletsPanel } from "./wallets";

type Market = { price: string | null; borrowApy: number; liquidity: string; policyLtv: string; lltv: string };
const money = (v: number, digits = 2) => v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

const HOW = [
  ["Supply tokenized stocks on Base", "S&P 500 (deSPXA) or Apple (AAPLc) tokens go into Morpho. You keep the exposure."],
  ["Borrow USDC", "Up to 35% of their value, at a variable rate. Repay any time."],
  ["Move it to Stellar", "Circle's bridge burns USDC on Base and mints it on Stellar."],
  ["Spend, then bring it back", "Pay from your own Stellar wallet. Repay to get all your shares back."],
];

export function Login() {
  const router = useRouter();
  const { evm, stellar, session, verified } = useSession();
  const [market, setMarket] = useState<Market | null>(null);

  useEffect(() => { api<Market>("/api/market").then(setMarket, () => {}); }, []);

  const price = market?.price ? money(Number(pricePerToken(BigInt(market.price))) / 1e6) : null;
  const apy = market ? money(market.borrowApy * 100) : null;
  const free = market ? money(Number(BigInt(market.liquidity)) / 1e6, 0) : null;

  return (
    <>
      <Nav links={false} />
      <main className="mx-auto max-w-6xl px-5 pb-16">
        <section className="grid items-center gap-10 py-12 lg:grid-cols-[1.25fr_1fr] lg:py-16">
          <div>
            <h1 className="rise text-5xl font-light leading-[1.02] tracking-tight sm:text-7xl">Borrow against your stocks. Spend on Stellar.</h1>
            <p className="rise mt-6 max-w-xl text-xl text-muted" style={{ animationDelay: "0.12s" }}>
              Lock tokenized S&amp;P&nbsp;500 or Apple shares on Base and borrow up to {market ? pct(market.policyLtv, 0) : "35%"} of their value in USDC
              {apy && <>, from <span className="text-ink">{apy}% a year</span> right now</>}. You keep your exposure.
            </p>
            <dl className="rise mt-10 grid max-w-xl grid-cols-3 gap-6" style={{ animationDelay: "0.24s" }}>
              {[
                ["1 deSPXA", price && `${price}`, "USDC"],
                [<Term key="r" tip={TIPS.rate}>Borrow rate</Term>, apy && `${apy}%`, "a year, variable"],
                [<Term key="l" tip={TIPS.liquidity}>Free to borrow</Term>, free, "USDC in the market"],
              ].map(([k, v, unit], i) => (
                <div key={i}>
                  <dt className="text-sm text-muted">{k}</dt>
                  <dd className="mt-1 font-display text-3xl font-light tracking-tight sm:text-4xl"><Ticker value={v as string | null} /></dd>
                  <dd className="text-sm text-muted">{unit}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-6 flex items-center gap-2 text-sm text-muted">
              <span className="relative flex size-2"><span className="absolute inline-flex size-full animate-ping rounded-full bg-room opacity-60 motion-reduce:hidden" /><span className="relative inline-flex size-2 rounded-full bg-room" /></span>
              Read live from Morpho on Base
            </p>
          </div>

          <div className="rise rounded-[2rem] border border-line bg-surface p-7 shadow-[0_30px_60px_-30px_rgb(14_26_43/0.25)] sm:p-9" style={{ animationDelay: "0.2s" }}>
            <h2 className="text-2xl font-medium">{verified ? "You're signed in" : "Sign in with your wallets"}</h2>
            <p className="mt-1 text-muted">One wallet on Base, one on Stellar. No email, no password.</p>
            <div className="mt-6"><WalletsPanel stacked onSignedIn={() => setTimeout(() => router.push("/dashboard"), 1200)} /></div>
            {session ? (
              <Link className="btn btn-primary w-full" href="/dashboard">Open your dashboard</Link>
            ) : (
              <p className="border-t border-line pt-5 text-sm text-muted">
                Just looking? <Link className="font-semibold text-action underline" href="/dashboard">See the dashboard without signing in</Link>.
              </p>
            )}
          </div>
        </section>

        <section className="on-hero overflow-hidden rounded-[2rem] bg-hero text-white" aria-labelledby="how">
          <div className="grid items-center gap-6 p-7 sm:p-10 lg:grid-cols-[1fr_1.1fr]">
            <div>
              <h2 id="how" className="text-3xl font-light tracking-tight sm:text-4xl">How it works</h2>
              <ol className="mt-8 space-y-6">
                {HOW.map(([title, body], i) => (
                  <li key={title} className="flex gap-4">
                    <span className="grid size-8 shrink-0 place-items-center rounded-full border border-hero-accent/60 font-display text-sm text-hero-accent">{i + 1}</span>
                    <div><p className="font-semibold">{title}</p><p className="text-hero-muted">{body}</p></div>
                  </li>
                ))}
              </ol>
            </div>
            <Orbit base={!!evm} stellar={!!stellar} linked={verified} />
          </div>
          <p className="border-t border-white/10 px-7 py-4 text-sm text-hero-muted sm:px-10">
            Your collateral stays in Morpho on Base. If it falls far enough that the loan reaches its market's limit (62.5% to 77% of its value), it is sold to repay the loan.
          </p>
        </section>
      </main>
    </>
  );
}
