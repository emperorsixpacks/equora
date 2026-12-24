"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { usdc } from "../lib/format";
import { useSession } from "../lib/session";
import { KaminoActions, type KaminoPosition, type KaminoRouteRow } from "./kamino-actions";
import { Ticker } from "./ticker";
import { ChainDot, TokenIcon } from "./token";

type Snapshot = {
  slot: string;
  collateral: { price: string; priceAgeSeconds: number; ltvPct: number; liquidationPct: number; depositRoom: string };
  usdc: { available: string; borrowApy: number; utilization: number };
  blockers: string[];
};
type Row = { route: KaminoRouteRow; snapshot: Snapshot | null };

const POLICY_LTV = 0.35;
const dollars = (v: string | number) => `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const age = (s: number) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);
const room = (raw: string) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 0 });
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;

/** Kamino xStocks on Solana, laid out like the Base market: pick a token, see your loan, act on the right. */
export function SolanaMarkets() {
  const { solana, solanaLinked } = useSession();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [position, setPosition] = useState<KaminoPosition | null>(null);
  const [positionError, setPositionError] = useState("");

  const loadRows = useCallback(() => api<Row[]>("/api/kamino").then((r) => { setRows(r); setError(""); }, (e) => setError((e as Error).message)), []);
  const loadPosition = useCallback(async () => {
    if (!solanaLinked) return setPosition(null);
    await api<KaminoPosition>("/api/kamino/position").then((p) => { setPosition(p); setPositionError(""); }, (e) => setPositionError((e as Error).message));
  }, [solanaLinked]);
  useEffect(() => { void loadRows(); const t = setInterval(loadRows, 60_000); return () => clearInterval(t); }, [loadRows]);
  useEffect(() => { setPosition(null); void loadPosition(); const t = setInterval(loadPosition, 30_000); return () => clearInterval(t); }, [loadPosition, solana]);

  // Open on a token this wallet already uses, else the first.
  const held = position?.deposits.map((d) => d.reserve) ?? [];
  const current = rows?.find((r) => r.route.routeId === selected) ?? rows?.find((r) => held.includes(r.route.reserve)) ?? rows?.[0] ?? null;
  const pool = rows?.find((r) => r.snapshot)?.snapshot ?? null;
  const writable = rows?.some((r) => r.route.state === "ENABLED_WRITE") ?? false;
  const owe = position ? position.borrows.reduce((x, b) => x + Number(b.valueUsd), 0) : null;
  const supplied = position ? position.deposits.reduce((x, d) => x + Number(d.valueUsd), 0) : null;
  const done = useCallback(async () => { await Promise.all([loadPosition(), loadRows()]); }, [loadPosition, loadRows]);

  return (
    <section aria-labelledby="solana">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 font-medium text-ink">
              <ChainDot chain="Solana" />xStocks → USDC
            </span>
            Kamino market on Solana
            <span className="rounded-full bg-surface px-2 py-0.5 text-xs font-semibold">{writable ? "Mainnet pilot" : "Read only"}</span>
          </p>
          <h1 id="solana" className="mt-3 text-4xl font-light tracking-tight sm:text-5xl">Borrow on Solana</h1>
        </div>
        {pool && (
          <dl className="flex gap-8 text-sm">
            <div><dt className="text-muted">Free to borrow</dt><dd className="font-semibold">{usdc(pool.usdc.available)}</dd></div>
            <div><dt className="text-muted">Borrow rate</dt><dd className="font-semibold">{(pool.usdc.borrowApy * 100).toFixed(2)}% <span className="font-normal text-muted">variable</span></dd></div>
            <div className="hidden sm:block"><dt className="text-muted">Pool in use</dt><dd className="font-semibold">{(pool.usdc.utilization * 100).toFixed(0)}%</dd></div>
          </dl>
        )}
      </header>

      {error && !rows ? <p className="mt-6 text-sm text-danger">Could not read Kamino: {error}</p> : (
        <TokenPicker rows={rows} selected={current?.route.routeId ?? ""} held={held} badges={writable} onSelect={setSelected} />
      )}

      {solanaLinked && (
        <dl className="mt-8 grid grid-cols-2 gap-x-6 gap-y-6 border-y border-line py-6 lg:grid-cols-4">
          <Stat label="You owe" value={owe === null ? null : owe.toFixed(2)} unit="USD, in USDC" />
          <Stat label="Your collateral" value={supplied === null ? null : supplied.toFixed(2)} unit={position?.deposits.length ? `USD in ${position.deposits.map((d) => d.symbol).join(", ")}` : "USD supplied"} />
          <Stat label="Kamino borrow limit" value={position ? Number(position.borrowLimitUsd ?? 0).toFixed(2) : null} unit="USD, before Equora's tighter cap" />
          <Stat label="Borrow rate" value={pool ? (pool.usdc.borrowApy * 100).toFixed(2) : null} unit="% a year, variable" />
        </dl>
      )}
      {positionError && <p className="mt-3 text-sm text-danger">Could not read your Kamino loan: {positionError}</p>}

      <div className="mt-8 grid items-start gap-6 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-6">
          {solanaLinked && position && <LtvMeter position={position} protocolLtvPct={current?.snapshot?.collateral.ltvPct ?? null} />}
          {current ? <TokenDetails row={current} /> : <div className="skeleton h-56 rounded-[2rem] text-ink" role="status"><span className="sr-only">Reading Kamino on Solana</span></div>}
        </div>
        <KaminoActions route={current?.route ?? null} routes={rows?.map((r) => r.route) ?? []} position={position} onDone={done} />
      </div>
    </section>
  );
}

/** `badges`: mark read-only cards only when some cards are writable; otherwise the header says it once. */
function TokenPicker({ rows, selected, held, badges, onSelect }: { rows: Row[] | null; selected: string; held: string[]; badges: boolean; onSelect: (id: string) => void }) {
  if (!rows) return (
    <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" role="status">
      <span className="sr-only">Loading Kamino tokens</span>
      {Array.from({ length: 5 }, (_, i) => <div key={i} aria-hidden="true" className="skeleton h-28 rounded-2xl text-ink" />)}
    </div>
  );
  return (
    <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" role="radiogroup" aria-label="Solana collateral">
      {rows.map(({ route: r, snapshot: s }) => {
        const on = r.routeId === selected;
        const mine = held.includes(r.reserve);
        const old = s && s.collateral.priceAgeSeconds > 900;
        return (
          <button key={r.routeId} type="button" role="radio" aria-checked={on} onClick={() => onSelect(r.routeId)}
            className={`rounded-2xl border p-4 text-left transition-colors ${on ? "border-action bg-surface shadow-[0_0_0_1px_var(--color-action)]" : "border-line bg-surface/60 hover:border-ink/30 hover:bg-surface"}`}>
            <span className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2.5"><TokenIcon symbol={r.symbol} exposure={r.exposure} chain="Solana" size={30} /><span className="font-display text-lg font-semibold">{r.symbol}</span></span>
              {mine ? <span className="rounded-full bg-action/10 px-2 py-0.5 text-xs font-semibold text-action">Your loan</span>
                : badges && r.state !== "ENABLED_WRITE" ? <span className="rounded-full bg-ground px-2 py-0.5 text-xs font-semibold text-muted">Read only</span> : null}
            </span>
            <span className="block truncate text-sm text-muted">{r.exposure}</span>
            {s ? (
              <span className="mt-2 block text-sm">
                <span className="font-semibold">{dollars(s.collateral.price)}</span>
                <span className={`ml-1 text-xs ${old ? "text-caution" : "text-muted"}`}>{age(s.collateral.priceAgeSeconds)} old</span>
                <span className="block text-xs text-muted">up to {s.collateral.ltvPct}% · sold at {s.collateral.liquidationPct}%</span>
              </span>
            ) : <span className="mt-2 block text-xs text-danger">Not readable</span>}
          </button>
        );
      })}
    </div>
  );
}

/** Where the loan sits against Equora's cap, Kamino's starting limit and the liquidation line. Kamino's own figures. */
function LtvMeter({ position: p, protocolLtvPct }: { position: KaminoPosition; protocolLtvPct: number | null }) {
  const ltv = p.loanToValue === null ? 0 : Number(p.loanToValue);
  const liq = p.liquidationLtv === null || Number(p.liquidationLtv) === 0 ? null : Number(p.liquidationLtv);
  const pctOf = (x: number) => `${Math.min(Math.max(x * 100, 0), 100).toFixed(1)}%`;
  const marks = [
    { at: POLICY_LTV, label: "Equora cap", cls: "bg-white" },
    ...(protocolLtvPct ? [{ at: protocolLtvPct / 100, label: "Kamino limit", cls: "bg-hero-muted" }] : []),
    ...(liq ? [{ at: liq, label: "Sold", cls: "bg-danger-hero" }] : []),
  ];
  const headline = !p.obligation || ltv === 0
    ? "Nothing borrowed on Solana, so no fall in price can liquidate you."
    : liq && ltv >= liq ? "This loan can be sold now. Repay or add collateral."
    : `Your loan is ${(ltv * 100).toFixed(1)}% of your collateral${liq ? `. Kamino sells at ${(liq * 100).toFixed(0)}%` : ""}.`;
  return (
    <section className="on-hero overflow-hidden rounded-[2rem] bg-hero p-6 text-white sm:p-8" aria-labelledby="sol-ltv">
      <h3 id="sol-ltv" className="text-sm font-semibold text-hero-muted">Loan to value</h3>
      <p className="mt-3 max-w-2xl font-display text-3xl font-light leading-tight tracking-tight sm:text-4xl">{headline}</p>
      <div className="relative mt-10 pb-12">
        <div className="relative h-4 overflow-hidden rounded-full bg-hero-2">
          <div className="absolute inset-y-0 left-0 rounded-full bg-white transition-[width] duration-700 motion-reduce:transition-none" style={{ width: pctOf(ltv) }} />
        </div>
        {marks.map((m, i) => (
          <div key={m.label} className="absolute top-0" style={{ left: pctOf(m.at) }}>
            <div className={`-ml-px h-6 w-0.5 -translate-y-1 ${m.cls}`} />
            <span className={`absolute -translate-x-1/2 whitespace-nowrap text-xs text-hero-muted ${i % 2 ? "top-11" : "top-6"}`}>{m.label} {(m.at * 100).toFixed(0)}%</span>
          </div>
        ))}
      </div>
      {p.hasUnsupported && <p className="mt-2 rounded-xl bg-hero-2 px-3 py-2 text-sm">This loan holds assets Equora does not track, so Equora will not add risk to it.</p>}
      <p className="mt-4 text-xs text-hero-muted">Kamino's own figures, read at Solana slot {p.slot}. Equora refuses any borrow past its {POLICY_LTV * 100}% cap, even where Kamino would allow more.</p>
    </section>
  );
}

function TokenDetails({ row: { route: r, snapshot: s } }: { row: Row }) {
  const facts: [string, string][] = s ? [
    ["Price", `${dollars(s.collateral.price)}, ${age(s.collateral.priceAgeSeconds)} old`],
    ["Borrow up to", `${s.collateral.ltvPct}% of its value`],
    ["Sold at", `${s.collateral.liquidationPct}% loan to value`],
    ["Deposit room", `${room(s.collateral.depositRoom)} ${r.symbol}`],
    ["Read at", `Solana slot ${s.slot}`],
    ["Reserve", short(r.reserve)],
  ] : [];
  return (
    <section className="rounded-[2rem] border border-line bg-surface p-6" aria-labelledby="sol-details">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="sol-details" className="font-display text-xl font-medium">{r.symbol} <span className="text-base text-muted">{r.exposure}</span></h3>
        <a className="text-sm text-action underline" href="https://kamino.com/borrow?assetClass=equities" target="_blank" rel="noreferrer">View on Kamino</a>
      </div>
      {!s ? <p className="mt-3 text-sm text-danger">This token could not be read from Solana.</p> : (
        <dl className="mt-4 grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
          {facts.map(([k, v]) => <div key={k} className="flex justify-between gap-3 border-b border-line pb-2"><dt className="text-muted">{k}</dt><dd className="text-right font-medium">{v}</dd></div>)}
        </dl>
      )}
      {s && s.blockers.length > 0 && (
        <div className="mt-4 rounded-xl bg-ground px-3 py-2 text-sm">
          <p className="font-semibold text-caution">New borrowing would be refused right now because:</p>
          <ul className="mt-1 list-disc pl-5 text-muted">{s.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
        </div>
      )}
      <p className="mt-4 text-xs text-muted">Prices update less often when US markets are closed. All nine tokens borrow from one shared USDC pool.</p>
    </section>
  );
}

function Stat({ label, value, unit }: { label: string; value: string | null; unit: string }) {
  return (
    <div>
      <dt className="text-sm text-muted">{label}</dt>
      <dd className="mt-1 font-display text-3xl font-light tracking-tight sm:text-4xl"><Ticker value={value} /></dd>
      <dd className="text-sm text-muted">{unit}</dd>
    </div>
  );
}
