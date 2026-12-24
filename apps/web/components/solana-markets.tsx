"use client";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { usdc } from "../lib/format";
import { useSession } from "../lib/session";

type Row = {
  route: { routeId: string; symbol: string; exposure: string; state: string; note: string | null; reserve: string; market: string };
  snapshot: {
    slot: string;
    collateral: { price: string; priceAgeSeconds: number; ltvPct: number; liquidationPct: number; depositRoom: string };
    usdc: { available: string; borrowApy: number; utilization: number };
    blockers: string[];
  } | null;
};

type KaminoPosition = {
  obligation: string | null; slot: string; hasUnsupported: boolean;
  deposits: { reserve: string; symbol: string; amount: string; valueUsd: string }[];
  borrows: { reserve: string; symbol: string; amount: string; valueUsd: string }[];
  loanToValue: string | null; liquidationLtv: string | null; borrowLimitUsd: string | null;
};
const dollars = (v: string) => `$${Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pctOf = (v: string | null) => (v === null ? "n/a" : `${(Number(v) * 100).toFixed(1)}%`);

/** The linked wallet's standard Kamino loan, read from Solana. Shows every asset in it, supported or not. */
function KaminoPositionCard() {
  const { solana, solanaLinked } = useSession();
  const [p, setP] = useState<KaminoPosition | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    setP(null); setError("");
    if (!solanaLinked) return;
    let current = true;
    api<KaminoPosition>("/api/kamino/position").then((x) => current && setP(x), (e) => current && setError((e as Error).message));
    return () => { current = false; };
  }, [solana, solanaLinked]);
  if (!solanaLinked) return null;
  return (
    <div className="mt-4 rounded-2xl bg-ground p-4 text-sm" aria-live="polite">
      <p className="font-semibold">Your Kamino position</p>
      {error ? <p className="mt-1 text-danger">Could not read it: {error}</p>
        : !p ? <div className="skeleton mt-2 h-10 rounded-xl text-ink" role="status"><span className="sr-only">Reading your Kamino position</span></div>
        : !p.obligation ? <p className="mt-1 text-muted">No Kamino loan in the xStocks market for this wallet.</p>
        : (
          <>
            <ul className="mt-2 space-y-1">
              {p.deposits.map((d) => <li key={d.reserve}>Supplied {d.symbol}: {dollars(d.valueUsd)}</li>)}
              {p.borrows.map((b) => <li key={b.reserve}>Borrowed {b.symbol}: {dollars(b.valueUsd)}</li>)}
            </ul>
            <p className="mt-2 text-muted">Loan to value {pctOf(p.loanToValue)}, liquidation at {pctOf(p.liquidationLtv)}. Kamino's own figures, read at slot {p.slot}.</p>
            {p.hasUnsupported && <p className="mt-2 text-caution">This loan holds assets Equora does not track, so Equora will not add risk to it.</p>}
          </>
        )}
    </div>
  );
}

const age = (s: number) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);
const room = (raw: string) => (Number(raw) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 0 });

/** Kamino xStocks routes on Solana: live figures only. Solana borrowing is not switched on. */
export function SolanaMarkets() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    const load = () => api<Row[]>("/api/kamino").then((r) => { if (current) { setRows(r); setError(""); } }, (e) => current && setError((e as Error).message));
    void load(); const t = setInterval(load, 60_000);
    return () => { current = false; clearInterval(t); };
  }, []);
  const pool = rows?.find((r) => r.snapshot)?.snapshot;

  return (
    <section className="mt-10 rounded-[2rem] border border-line bg-surface p-6" aria-labelledby="solana">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="solana" className="text-xl font-medium">Also on Solana: Kamino xStocks</h2>
          <p className="mt-1 max-w-2xl text-sm text-muted">Live from Kamino's lending market on Solana mainnet. Borrowing here is not switched on in Equora yet, so these are figures only.</p>
        </div>
        <span className="rounded-full bg-ground px-3 py-1 text-xs font-semibold text-muted">Read only</span>
      </div>
      <KaminoPositionCard />

      {error && !rows ? <p className="mt-4 text-sm text-danger">Could not read Kamino: {error}</p>
        : !rows ? <div className="skeleton mt-5 h-48 rounded-2xl text-ink" role="status"><span className="sr-only">Reading Kamino on Solana</span></div>
        : (
          <>
            {pool && (
              <p className="mt-4 text-sm">
                <span className="font-semibold">{usdc(pool.usdc.available)}</span> free to borrow in the shared USDC pool, at{" "}
                <span className="font-semibold">{(pool.usdc.borrowApy * 100).toFixed(2)}%</span> a year, variable. All nine tokens borrow from this one pool.
              </p>
            )}
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[36rem] text-sm">
                <thead className="text-left text-muted">
                  <tr><th className="py-2 font-normal">Token</th><th className="py-2 text-right font-normal">Price</th><th className="py-2 text-right font-normal">Borrow up to</th><th className="py-2 text-right font-normal">Sold at</th><th className="py-2 text-right font-normal">Deposit room</th></tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {rows.map(({ route: r, snapshot: s }) => (
                    <tr key={r.routeId}>
                      <td className="py-2.5"><span className="font-semibold">{r.symbol}</span> <span className="text-muted">{r.exposure}</span></td>
                      {s ? (
                        <>
                          <td className="py-2.5 text-right">
                            ${Number(s.collateral.price).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            <span className={`block text-xs ${s.collateral.priceAgeSeconds > 900 ? "text-caution" : "text-muted"}`}>{age(s.collateral.priceAgeSeconds)} old</span>
                          </td>
                          <td className="py-2.5 text-right">{s.collateral.ltvPct}%</td>
                          <td className="py-2.5 text-right">{s.collateral.liquidationPct}%</td>
                          <td className="py-2.5 text-right">{room(s.collateral.depositRoom)} {r.symbol}</td>
                        </>
                      ) : <td colSpan={4} className="py-2.5 text-right text-danger">Not readable</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-xs text-muted">
              "Borrow up to" is Kamino's maximum starting loan to value; "Sold at" is its liquidation threshold. Prices update less often when US markets are closed.
              {pool && <> Read at Solana slot {pool.slot}.</>}{" "}
              <a className="text-action underline" href="https://kamino.com/borrow?assetClass=equities" target="_blank" rel="noreferrer">View on Kamino</a>
            </p>
          </>
        )}
    </section>
  );
}
