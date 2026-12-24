"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { formatUnits } from "viem";
import { pricePerToken } from "../../../packages/risk/src/scenario";
import { api } from "../lib/api";
import { pct, sharesShown, usdc } from "../lib/format";
import { useSession } from "../lib/session";
import { LoanPanel, type Market, type Position } from "./loan-panel";
import { MarketPicker, type MarketRow } from "./markets";
import { RiskPanel } from "./risk-panel";
import { Runway } from "./runway";
import { Shell } from "./shell";
import { Term, TIPS } from "./term";
import { ChainDot } from "./token";
import { Ticker } from "./ticker";

type Transfer = { direction: "to_stellar" | "to_base"; state: string; amount: string | null };
const FINAL = new Set(["COMPLETE", "BURN_FAILED", "BLOCKED"]);
const num = (v: bigint | string, decimals: number, digits = 2) =>
  Number(formatUnits(BigInt(v), decimals)).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

export function Dashboard() {
  const { evm, stellar, session, verified } = useSession();
  const [market, setMarket] = useState<Market | null>(null);
  const [marketError, setMarketError] = useState("");
  const [position, setPosition] = useState<Position | null>(null);
  const [positionError, setPositionError] = useState("");
  const [limit, setLimit] = useState<string | null>(null);
  const [stellarUsdc, setStellarUsdc] = useState<string>("");
  const [transit, setTransit] = useState<Transfer[]>([]);
  const [rows, setRows] = useState<MarketRow[] | null>(null);
  const [routeId, setRouteId] = useState<string | null>(null);

  // Markets, and which one this person is looking at: the URL's ?market=SYMBOL, else one they already use.
  const loadRows = useCallback(async () => {
    const list = await api<MarketRow[]>(`/api/markets${evm ? `?owner=${evm}` : ""}`).catch(() => null);
    if (!list) return;
    setRows(list);
    setRouteId((cur) => {
      if (cur) return cur;
      const want = new URLSearchParams(window.location.search).get("market")?.toLowerCase();
      const used = list.find((r) => r.position && (BigInt(r.position.debt) > 0n || BigInt(r.position.collateral) > 0n));
      return (list.find((r) => r.route.symbol.toLowerCase() === want) ?? used ?? list[0]!).route.routeId;
    });
  }, [evm]);
  const choose = (id: string) => {
    setRouteId(id);
    const sym = rows?.find((r) => r.route.routeId === id)?.route.symbol;
    if (sym) window.history.replaceState(null, "", `?market=${sym}`);
  };

  const refresh = useCallback(async () => {
    if (!routeId) return;
    const q = `route=${encodeURIComponent(routeId)}`;
    try { setMarket(await api<Market>(`/api/market?${q}`)); setMarketError(""); }
    catch (e) { setMarketError((e as Error).message); }
    if (!evm) return;
    await Promise.all([
      api<Position>(`/api/position?${q}&owner=${evm}`).then((p) => { setPosition(p); setPositionError(""); }, (e) => setPositionError(e.message)),
      // The limit does not depend on the amount asked for.
      api<{ maxBorrow: string }>(`/api/quote?${q}&owner=${evm}&amount=0.000001`).then((q) => setLimit(q.maxBorrow), () => setLimit(null)),
    ]);
  }, [evm, routeId]);

  useEffect(() => { void loadRows(); const t = setInterval(loadRows, 60_000); return () => clearInterval(t); }, [loadRows]);
  useEffect(() => { setPosition(null); setLimit(null); setMarket(null); }, [evm, routeId]);
  useEffect(() => { void refresh(); const t = setInterval(refresh, 30_000); return () => clearInterval(t); }, [refresh]);
  useEffect(() => {
    if (!verified) return setTransit([]);
    const load = () => api<Transfer[]>("/api/transfers").then((l) => setTransit(l.filter((t) => !FINAL.has(t.state))), () => {});
    void load(); const t = setInterval(load, 15_000); return () => clearInterval(t);
  }, [verified]);
  useEffect(() => {
    if (!stellar) return;
    setStellarUsdc("");
    fetch(`https://horizon.stellar.org/accounts/${stellar}`).then(async (r) => {
      if (r.status === 404) return setStellarUsdc("Account not funded");
      const b = (await r.json()).balances?.find((x: any) => x.asset_code === "USDC" && x.asset_issuer === "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
      setStellarUsdc(b ? `${Number(b.balance).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC` : "No USDC trustline");
    }, () => setStellarUsdc("Unavailable"));
  }, [stellar]);

  const done = useCallback(async () => { await Promise.all([refresh(), loadRows()]); }, [refresh, loadRows]);
  const price = market?.price ? BigInt(market.price) : null;
  const route = market?.route;
  const sym = route?.symbol ?? "";
  const dec = route?.decimals ?? 18;
  const shares = position && route?.b20 ? sharesShown(position.collateral, dec, position.uiMultiplier) : null;
  const c = position ? BigInt(position.collateral) : 0n;
  const d = position ? BigInt(position.debt) : 0n;

  return (
    <Shell>
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="flex items-center gap-2 text-sm text-muted">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 font-medium text-ink"><ChainDot chain="Base" />{sym || "…"} → USDC</span>
            Morpho market on Base
          </p>
          <h1 className="mt-3 text-4xl font-light tracking-tight sm:text-5xl">{evm ? "Your credit line" : "Borrow against tokenized stocks"}</h1>
        </div>
        {market && (
          <p className="text-sm text-muted">1 {sym} = <span className="font-semibold text-ink">{price ? usdc(pricePerToken(price, false, dec)) : "unavailable"}</span>{market.stale && <span className="text-caution">, out of date</span>}</p>
        )}
      </header>
      <MarketPicker rows={rows} selected={routeId ?? ""} onSelect={choose} />

      {evm && (
        <dl className="mt-8 grid grid-cols-2 gap-x-6 gap-y-6 border-y border-line py-6 lg:grid-cols-4">
          <Stat label="You owe" value={position ? num(d, 6) : null} unit="USDC" />
          <Stat label="Your collateral" value={position ? num(c, dec, 4) : null} unit={`${sym}${shares ? ` (${shares} shares)` : ""}${position?.value ? `, worth ${usdc(position.value)}` : ""}`} />
          <Stat label={<Term tip={TIPS.limit}>You can still borrow</Term>} value={limit === null ? null : num(limit, 6)} unit="USDC" />
          <Stat label={<Term tip={TIPS.rate}>Borrow rate</Term>} value={market ? (market.borrowApy * 100).toFixed(2) : null} unit="% a year, variable" />
        </dl>
      )}
      {positionError && <p className="mt-3 text-sm text-danger">Could not read your position: {positionError}</p>}

      <div className="mt-8 grid items-start gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-6">
          {!evm ? <Welcome market={market} /> : position && price
            ? <Runway collateral={c} debt={d} price={price} lltv={BigInt(market!.lltv)} policyLtv={BigInt(market!.policyLtv)} symbol={sym} decimals={dec} index={route?.symbol === "deSPXA"} />
            : <div className="h-80 animate-pulse rounded-[2rem] bg-hero/90 motion-reduce:animate-none" aria-label="Reading your position" />}
          {evm && position && <Money base={usdc(position.loanBalance)} stellar={stellar ? stellarUsdc || "Reading…" : null} transit={transit} verified={verified} />}
          {evm && routeId && <RiskPanel owner={evm} route={routeId} verified={verified} version={position ? `${position.debt}:${position.collateral}:${position.loanBalance}` : ""} />}
          {market ? <Details market={market} /> : <p className="text-muted">{marketError ? `Could not read the market: ${marketError}` : "Reading the market from Base…"}</p>}
        </div>
        <LoanPanel evm={evm} session={session} verified={verified} market={market} position={position} limit={limit} onDone={done} />
      </div>
      <Link href="/solana" className="group mt-12 flex items-center justify-between gap-4 rounded-[2rem] border border-line bg-surface p-6 transition-colors hover:border-ink/30">
        <span>
          <span className="flex items-center gap-2 text-sm text-muted"><ChainDot chain="Solana" />Kamino on Solana</span>
          <span className="mt-1 block font-display text-xl font-medium">Hold xStocks? Borrow against them on Solana.</span>
        </span>
        <span aria-hidden="true" className="grid size-10 place-items-center rounded-full bg-ground text-lg transition-transform group-hover:translate-x-1">→</span>
      </Link>
    </Shell>
  );
}

function Stat({ label, value, unit }: { label: React.ReactNode; value: string | null; unit: string }) {
  return (
    <div>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mt-1 font-display text-3xl font-light tracking-tight sm:text-4xl"><Ticker value={value} /></dd>
      <dd className="text-sm text-muted">{unit}</dd>
    </div>
  );
}

function Money({ base, stellar, transit, verified }: { base: string; stellar: string | null; transit: Transfer[]; verified: boolean }) {
  const moving = transit.reduce((sum, t) => sum + (t.amount ? BigInt(t.amount) : 0n), 0n);
  const stops = [
    { name: "Base wallet", value: base, sub: "used to repay" },
    { name: "On the way", value: transit.length ? usdc(moving) : "Nothing", sub: transit.length ? `${transit.length} transfer${transit.length > 1 ? "s" : ""} in progress` : verified ? "no open transfers" : "sign in to see transfers" },
    { name: "Stellar wallet", value: stellar ?? "Not connected", sub: "ready to spend" },
  ];
  return (
    <section aria-labelledby="money" className="rounded-[2rem] border border-line bg-surface p-6">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="money" className="text-xl font-medium">Where your USDC is</h2>
        <Link className="btn btn-secondary min-h-10 text-sm" href="/transfers">Move USDC</Link>
      </div>
      <ol className="relative mt-6 grid grid-cols-3 gap-4">
        <span aria-hidden="true" className="absolute left-[16%] right-[16%] top-[7px] h-0.5 bg-line" />
        {transit.length > 0 && <span aria-hidden="true" className="absolute left-[16%] right-[50%] top-[7px] h-0.5 animate-pulse bg-action motion-reduce:animate-none" />}
        {stops.map((s, i) => (
          <li key={s.name} className="relative text-center">
            <span aria-hidden="true" className={`mx-auto block size-4 rounded-full border-4 border-surface ${i === 1 && transit.length ? "bg-action" : "bg-ink"}`} />
            <p className="mt-3 text-sm text-muted">{s.name}</p>
            <p className="font-display text-lg font-medium sm:text-xl">{s.value}</p>
            <p className="text-xs text-muted sm:text-sm">{s.sub}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Welcome({ market }: { market: Market | null }) {
  const { openWallets } = useSession();
  const steps = [
    ["Supply tokenized stocks on Base", "deSPXA (S&P 500) or Apple shares go into Morpho, a lending market. You keep the exposure."],
    ["Borrow USDC", `Up to ${market ? pct(market.policyLtv, 0) : "35%"} of what they're worth, at a variable rate.`],
    ["Move it to Stellar", "Circle's bridge burns it on Base and mints it on Stellar."],
    ["Spend, then bring it back", "Repay any time to get all your shares back."],
  ];
  return (
    <section className="on-hero rounded-[2rem] bg-hero p-7 text-white sm:p-10" aria-labelledby="welcome">
      <h2 id="welcome" className="max-w-lg text-3xl font-light leading-tight tracking-tight sm:text-4xl">Sign in to see your room to fall, borrow and repay.</h2>
      <ol className="mt-8 grid gap-6 sm:grid-cols-2">
        {steps.map(([title, body], i) => (
          <li key={title} className="flex gap-4">
            <span className="grid size-8 shrink-0 place-items-center rounded-full border border-hero-accent/60 font-display text-sm text-hero-accent">{i + 1}</span>
            <div><p className="font-semibold">{title}</p><p className="text-sm text-hero-muted">{body}</p></div>
          </li>
        ))}
      </ol>
      <button type="button" className="btn btn-hero mt-8" onClick={openWallets}>Connect your wallets</button>
    </section>
  );
}

function Details({ market }: { market: Market }) {
  const rows: [React.ReactNode, string][] = [
    [<Term key="l" tip={TIPS.liquidity}>Free to borrow in the market</Term>, usdc(market.liquidity)],
    [<Term key="r" tip={TIPS.rate}>Borrow rate</Term>, `${(market.borrowApy * 100).toFixed(2)}% a year, variable`],
    [<Term key="c" tip={TIPS.cap}>Equora's limit</Term>, `${pct(market.policyLtv, 0)} of value, up to ${usdc(market.loanCap)} in the pilot`],
    [<Term key="q" tip={TIPS.liquidation}>Liquidation starts at</Term>, `${pct(market.lltv, 0)} of value`],
    ["Collateral token", `${market.route.symbol}, ${market.route.name}${market.route.b20 ? " (Coinbase tokenized stock)" : ""}`],
    ["Read at Base block", `${market.blockNumber}${market.stale ? ", out of date" : ""}`],
  ];
  return (
    <details className="group rounded-[2rem] border border-line bg-surface px-6 py-5">
      <summary className="flex cursor-pointer list-none items-center justify-between text-xl font-medium">
        Market details
        <span aria-hidden="true" className="grid size-8 place-items-center rounded-full bg-ground text-base transition-transform group-open:rotate-45 motion-reduce:transition-none">+</span>
      </summary>
      <dl className="mt-3 divide-y divide-line">
        {rows.map(([k, v], i) => <div key={i} className="flex justify-between gap-4 py-2.5 text-sm"><dt className="text-muted">{k}</dt><dd className="text-right font-semibold">{v}</dd></div>)}
      </dl>
      <a className="mt-2 inline-block text-sm text-action underline" href={`https://app.morpho.org/base/market/${market.marketId}`} target="_blank" rel="noreferrer">View this market on Morpho</a>
    </details>
  );
}
