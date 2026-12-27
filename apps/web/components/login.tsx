"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { useSession } from "../lib/session";
import { Compare, marketRows, useAllMarkets } from "./compare";
import { Estimator } from "./estimator";
import { Overview } from "./overview";
import { PageTransition } from "./page";
import { Band, Mark, Nav } from "./shell";
import { Ticker } from "./ticker";

const money = (v: number, digits = 2) => v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** An example grant, as the account page shows it: what the agent may do, and what the contract did. */
function GrantCard() {
  return (
    <figure className="panel w-full max-w-md bg-surface text-ink shadow-[8px_8px_0_0_#0e1030]" aria-label="Example grant">
      <div className="flex items-start justify-between gap-4 border-b-[1.5px] border-ink p-5">
        <div>
          <p className="text-sm font-semibold text-muted">Example grant</p>
          <p className="wide mt-0.5 text-xl font-black">Research agent</p>
        </div>
        <span className="chip border-room text-room">Active</span>
      </div>
      <dl className="grid grid-cols-3 gap-3 border-b-[1.5px] border-ink p-5 text-sm">
        <div><dt className="text-muted">Per payment</dt><dd className="num text-2xl">$25</dd></div>
        <div><dt className="text-muted">Per week</dt><dd className="num text-2xl">$100</dd></div>
        <div><dt className="text-muted">Ends</dt><dd className="num text-2xl">31 Jan</dd></div>
      </dl>
      <div className="border-b-[1.5px] border-ink p-5">
        <div className="flex justify-between text-sm"><span className="font-semibold">Spent this week</span><span className="num text-base">$42 of $100</span></div>
        <div className="mt-2 h-3 overflow-hidden rounded-full bg-ground ring-1 ring-ink/20"><div className="h-full w-[42%] rounded-full bg-ink" /></div>
        <p className="mt-2 text-xs text-muted">Pays only: Data API, Cloud GPU</p>
      </div>
      <ul className="divide-y divide-line text-sm">
        <li className="flex items-center justify-between gap-3 px-5 py-3">
          <span><span className="font-semibold">$12.00</span> to Data API</span>
          <span className="chip border-room bg-room text-white">Paid</span>
        </li>
        <li className="flex items-center justify-between gap-3 bg-danger/5 px-5 py-3">
          <span><span className="font-semibold">$80.00</span> to Cloud GPU<br /><span className="text-xs text-danger">Over the $25 per-payment cap</span></span>
          <span className="chip shrink-0 border-danger bg-danger text-white">Refused by the contract</span>
        </li>
      </ul>
    </figure>
  );
}

export function Login() {
  const { session, openWallets } = useSession();
  const { base, solana } = useAllMarkets();
  const router = useRouter();
  const loaded = base !== null && solana !== null;
  const rows = marketRows(base, solana);

  const apys = [
    ...(base ?? []).flatMap((r) => (r.market ? [r.market.borrowApy * 100] : [])),
    ...(solana ?? []).flatMap((r) => (r.snapshot ? [r.snapshot.usdc.borrowApy * 100] : [])),
  ].sort((a, b) => a - b);
  const apy = loaded && apys.length ? money(apys[0]) : null;
  // Kamino's tokens share one pool: count it once.
  const free = loaded
    ? money(((base ?? []).reduce((x, r) => x + (r.market ? Number(BigInt(r.market.liquidity)) : 0), 0) + Number(BigInt(solana?.find((r) => r.snapshot)?.snapshot?.usdc.available ?? "0"))) / 1e12, 1)
    : null;

  const borrow = (
    <div className="band-dark grid items-center gap-8 rounded-[1.5rem] bg-ink p-6 text-white sm:p-10 lg:grid-cols-[1fr_minmax(0,26rem)]">
      <div>
        <h3 className="text-2xl sm:text-3xl">Try it with live rates</h3>
        <p className="mt-3 max-w-md text-white/75">Pick a stock token and see how much USDC it could put in your account, what it costs, and how far its price could fall before the loan is at risk.</p>
        <dl className="mt-8 grid max-w-md grid-cols-2 gap-6">
          <div className="border-t-2 border-white/40 pt-3">
            <dt className="text-sm text-white/70">Rates from</dt>
            <dd className="num mt-1 text-4xl"><Ticker value={apy && `${apy}%`} /></dd>
            <dd className="text-xs text-white/60">a year, variable</dd>
          </div>
          <div className="border-t-2 border-white/40 pt-3">
            <dt className="text-sm text-white/70">Free to borrow</dt>
            <dd className="num mt-1 text-4xl"><Ticker value={free && `$${free}M`} /></dd>
            <dd className="text-xs text-white/60">USDC across pools</dd>
          </div>
        </dl>
      </div>
      <Estimator rows={loaded ? rows : null} signedIn={!!session} onConnect={openWallets} onOpen={(href) => router.push(href)} />
    </div>
  );

  return (
    <PageTransition>
      <Nav />
      <Band tone="stellar" title="Give your agents a budget, not your keys"
        lede="Equora is a USDC account on Stellar that your AI agents can spend from. You set the rules, a contract enforces them, and the money stays yours."
        aside={<div className="hidden w-full max-w-md lg:block"><GrantCard /></div>}>
        <div className="flex flex-wrap gap-3">
          {session
            ? <Link href="/accounts" className="btn btn-primary min-h-12 px-7">Open your accounts</Link>
            : <button type="button" onClick={openWallets} aria-haspopup="dialog" className="btn btn-primary min-h-12 px-7">Connect wallets</button>}
          <Link href="/markets" className="btn btn-secondary min-h-12 px-7">See borrowing rates</Link>
        </div>
        <p className="mt-4 text-sm text-ink/70">No email, no password. Your wallets sign everything.</p>
        <div className="mt-10 lg:hidden"><GrantCard /></div>
      </Band>

      <main className="mx-auto max-w-7xl px-5 pb-20 pt-14">
        <Overview borrow={borrow} markets={<div className="mt-20"><Compare base={base} solana={solana} limit={6} /></div>} />
      </main>

      <footer className="border-t-2 border-ink">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-5 py-8 text-sm text-muted">
          <Mark />
          <nav aria-label="Footer" className="flex flex-wrap gap-5">
            <Link href="/accounts" className="hover:text-ink">Accounts</Link>
            <Link href="/markets" className="hover:text-ink">Markets</Link>
            <Link href="/dashboard" className="hover:text-ink">Base</Link>
            <Link href="/solana" className="hover:text-ink">Solana</Link>
            <Link href="/transfers" className="hover:text-ink">Transfers</Link>
          </nav>
          <p>Stellar testnet and a mainnet pilot. Not financial advice.</p>
        </div>
      </footer>
    </PageTransition>
  );
}
