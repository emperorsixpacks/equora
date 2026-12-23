"use client";
import { useCallback, useEffect, useState } from "react";
import { formatUnits } from "viem";
import { useBaseAccount } from "../lib/use-base-account";
import { connectStellar, send, signBoth, type PreparedCall } from "../lib/wallets";
import { LtvRule } from "./ltv-rule";
import { RiskPanel } from "./risk-panel";

type Market = { blockNumber: string; price: string | null; priceError: string | null; stale: boolean; liquidity: string; borrowApy: number; lltv: string; policyLtv: string; loanCap: string; morpho: string; marketId: string };
type Position = { collateral: string; debt: string; collateralBalance: string; loanBalance: string; value: string | null; ltv: string | null; healthFactor: string | null };
type Session = { base: `0x${string}`; stellar: string; writeBlocked: string | null } | null;
type Quote = { maxBorrow: string; projectedLtv: string | null; blockers: string[] };

const usd = (v: string) => `${Number(formatUnits(BigInt(v), 6)).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`;
const eq = (v: string) => `${Number(formatUnits(BigInt(v), 18)).toLocaleString("en-US", { maximumFractionDigits: 6 })} deSPXA`;
const percent = (wad: string) => Number(formatUnits(BigInt(wad), 16));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

async function api<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

const ACTIONS = {
  supply: { label: "Supply collateral", unit: "deSPXA" },
  borrow: { label: "Borrow", unit: "USDC" },
  repayPartial: { label: "Repay part", unit: "USDC" },
  repayFull: { label: "Repay all", unit: null },
  withdraw: { label: "Withdraw collateral", unit: "deSPXA" },
} as const;
type Action = keyof typeof ACTIONS;

export function Dashboard() {
  const [market, setMarket] = useState<Market | null>(null);
  const [marketError, setMarketError] = useState("");
  const { address: evm, open: openBaseWallet } = useBaseAccount();
  const [stellar, setStellar] = useState<string | null>(null);
  const [stellarUsdc, setStellarUsdc] = useState<string>("");
  const [session, setSession] = useState<Session>(null);
  const [position, setPosition] = useState<Position | null>(null);
  const [action, setAction] = useState<Action>("borrow");
  const [amount, setAmount] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [log, setLog] = useState<{ text: string; hash?: string; failed?: boolean }[]>([]);
  const [busy, setBusy] = useState(false);
  const note = (text: string, hash?: string, failed?: boolean) => setLog((l) => [...l, { text, hash, failed }]);

  const refresh = useCallback(async () => {
    try { setMarket(await api<Market>("/api/market")); setMarketError(""); }
    catch (e) { setMarketError((e as Error).message); }
    if (evm) await api<Position>(`/api/position?owner=${evm}`).then(setPosition, (e) => note(e.message, undefined, true));
  }, [evm]);

  useEffect(() => { setPosition(null); }, [evm]);
  useEffect(() => { void refresh(); const t = setInterval(refresh, 30_000); return () => clearInterval(t); }, [refresh]);
  useEffect(() => { api<Session>("/api/session").then(setSession, () => {}); }, []);
  useEffect(() => {
    if (!stellar) return;
    fetch(`https://horizon.stellar.org/accounts/${stellar}`).then(async (r) => {
      if (r.status === 404) return setStellarUsdc("account not funded");
      const b = (await r.json()).balances?.find((x: any) => x.asset_code === "USDC" && x.asset_issuer === "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN");
      setStellarUsdc(b ? `${Number(b.balance).toLocaleString("en-US")} USDC` : "no USDC trustline");
    }, () => setStellarUsdc("unavailable"));
  }, [stellar]);

  // Live borrow preview; only the latest keystroke's answer is kept.
  useEffect(() => {
    setQuote(null);
    if (action !== "borrow" || !evm || !/^\d+(\.\d{1,6})?$/.test(amount)) return;
    let current = true;
    const t = setTimeout(() => api<Quote>(`/api/quote?owner=${evm}&amount=${amount}`).then((q) => current && setQuote(q), () => {}), 350);
    return () => { current = false; clearTimeout(t); };
  }, [action, amount, evm]);

  const run = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    try { await fn(); } catch (e) { note((e as Error).message.split("\n")[0]!, undefined, true); }
    finally { setBusy(false); }
  };
  const verified = !!session && session.base === evm && session.stellar === stellar;

  const verify = run(async () => {
    const { nonce, message } = await api<{ nonce: string; message: string }>("/api/auth/challenge", { base: evm, stellar });
    await api("/api/auth/verify", { nonce, ...(await signBoth(message, evm!, stellar!)) });
    setSession(await api<Session>("/api/session"));
    note("Both wallets verified.");
  });

  const submit = run(async () => {
    const { calls } = await api<{ calls: PreparedCall[] }>("/api/calls", { action, amount });
    for (const call of calls) {
      note(`${call.summary}: confirm in your wallet.`);
      await send(call, (hash) => note(`${call.summary}: sent.`, hash));
      note(`${call.summary}: confirmed.`);
    }
    setAmount("");
    await refresh();
  });

  const button = "min-h-11 border border-ink px-4 text-sm font-semibold";
  const rows: [string, string][] = position ? [
    ["Collateral on Base", eq(position.collateral)],
    ["Debt on Base", usd(position.debt)],
    ["Collateral value", position.value ? usd(position.value) : "price unavailable"],
    ["Health factor", position.healthFactor ? Number(formatUnits(BigInt(position.healthFactor), 18)).toFixed(2) : "no debt"],
    ["Unused deSPXA in wallet", eq(position.collateralBalance)],
    ["USDC in Base wallet", usd(position.loanBalance)],
  ] : [];

  return (
    <main className="mx-auto max-w-5xl px-5 py-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <p className="text-xl font-bold">Equora</p>
          <p className="text-sm text-muted">Base mainnet and Stellar public network</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a className="mr-2 text-sm text-action underline" href="/transfers">Transfers</a>
          <button className={button} disabled={busy} onClick={openBaseWallet}>{evm ? `Base ${short(evm)}` : "Connect Base"}</button>
          <button className={button} disabled={busy} onClick={run(async () => setStellar(await connectStellar()))}>{stellar ? `Stellar ${short(stellar)}` : "Connect Stellar"}</button>
          <button className={`${button} bg-ink text-surface`} disabled={busy || !evm || !stellar || verified} onClick={verify}>{verified ? "Wallets verified" : "Verify ownership"}</button>
        </div>
      </header>

      <section className="mt-14">
        <h1 className="max-w-2xl text-3xl font-semibold leading-tight sm:text-4xl">
          Borrow against your S&P 500 exposure without selling it.
        </h1>
        <p className="mt-3 max-w-xl text-muted">
          Your collateral stays in Morpho on Base. You can lose it if its value falls far enough.
        </p>
        <div className="mt-10">
          {market ? (
            <>
              <p className="mb-4 text-sm">
                {position ? <>Your loan is <strong className="text-2xl">{position.ltv ? `${percent(position.ltv).toFixed(1)}%` : "unpriced"}</strong> of your collateral's value.</> : "Connect your Base wallet to see where your loan stands."}
              </p>
              <LtvRule ltv={position?.ltv ? percent(position.ltv) : 0} projected={quote?.projectedLtv ? percent(quote.projectedLtv) : null} cap={percent(market.policyLtv)} lltv={percent(market.lltv)} />
            </>
          ) : <p className="text-muted">{marketError ? `Could not read the market: ${marketError}` : "Reading the market from Base…"}</p>}
        </div>
      </section>

      {evm && <RiskPanel owner={evm} verified={verified} version={position ? `${position.debt}:${position.collateral}:${position.loanBalance}` : ""} />}

      <div className="mt-10 grid gap-10 md:grid-cols-2">
        <section>
          <h2 className="text-lg font-semibold">Your balances</h2>
          {position ? (
            <dl className="mt-3 divide-y divide-line border-y border-line">
              {[...rows, ...(stellar ? [["USDC in Stellar wallet", stellarUsdc || "reading…"] as [string, string]] : [])].map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 py-2.5"><dt className="text-muted">{k}</dt><dd className="text-right font-medium">{v}</dd></div>
              ))}
            </dl>
          ) : <p className="mt-3 text-muted">Nothing to show until a Base wallet is connected.</p>}

          {market && (
            <>
              <h2 className="mt-8 text-lg font-semibold">The market now</h2>
              <dl className="mt-3 divide-y divide-line border-y border-line">
                {[
                  ["Price of 1 deSPXA", market.price ? usd((BigInt(market.price) * 10n ** 18n / 10n ** 36n).toString()) : "oracle unavailable"],
                  ["Available to borrow", usd(market.liquidity)],
                  ["Borrow APY, variable", `${(market.borrowApy * 100).toFixed(2)}%`],
                  ["Equora loan limit", usd(market.loanCap)],
                  ["Read at Base block", `${market.blockNumber}${market.stale ? " (stale)" : ""}`],
                ].map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-4 py-2.5"><dt className="text-muted">{k}</dt><dd className="text-right font-medium">{v}</dd></div>
                ))}
              </dl>
              <a className="mt-3 inline-block text-sm text-action underline" href={`https://app.morpho.org/base/market/${market.marketId}`} target="_blank" rel="noreferrer">View this market on Morpho</a>
            </>
          )}
        </section>

        <section className="self-start border border-line bg-surface p-5">
          <h2 className="text-lg font-semibold">Manage the loan</h2>
          <label className="mt-4 block text-sm text-muted" htmlFor="action">Action</label>
          <select id="action" className="mt-1 min-h-11 w-full border border-line bg-surface px-3" value={action} onChange={(e) => { setAction(e.target.value as Action); setAmount(""); }}>
            {Object.entries(ACTIONS).map(([k, a]) => <option key={k} value={k}>{a.label}</option>)}
          </select>
          {ACTIONS[action].unit && (
            <>
              <label className="mt-4 block text-sm text-muted" htmlFor="amount">Amount in {ACTIONS[action].unit}</label>
              <input id="amount" inputMode="decimal" className="mt-1 min-h-11 w-full border border-line px-3 text-lg" value={amount} onChange={(e) => setAmount(e.target.value.trim())} placeholder="0.00" />
            </>
          )}
          {quote && (
            <div className="mt-3 text-sm">
              <p>You can borrow up to {usd(quote.maxBorrow)}.</p>
              {quote.blockers.map((b) => <p key={b} className="text-danger">Not possible: {b}.</p>)}
            </div>
          )}
          <button className="mt-5 min-h-11 w-full bg-action font-semibold text-surface" disabled={busy || !verified || !!session?.writeBlocked || (!!ACTIONS[action].unit && !amount)} onClick={submit}>
            {ACTIONS[action].label}
          </button>
          <p className="mt-2 text-sm text-muted">
            {!verified ? "Connect both wallets and verify ownership to continue." : session?.writeBlocked ?? "Your wallet asks you to confirm each transaction."}
          </p>
          {log.length > 0 && (
            <ol className="mt-5 space-y-2 border-t border-line pt-4 text-sm" aria-live="polite">
              {log.map((l, i) => (
                <li key={i} className={l.failed ? "text-danger" : undefined}>
                  {l.text} {l.hash && <a className="text-action underline" href={`https://basescan.org/tx/${l.hash}`} target="_blank" rel="noreferrer">View on Basescan</a>}
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
    </main>
  );
}
