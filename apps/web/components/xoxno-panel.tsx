"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";

type Account = { id: string; spoke: number; collateralXlm: string; debtUsdc: string; collateralUsdWad: string; debtUsdWad: string; healthWad: string | null; liquidatable: boolean };
type Market = {
  network: string; controller: string; xlmConfig: { ltvBps: number; liquidationBps: number }; xlmPrice: { priceWad: string }; usdcPrice: { priceWad: string };
  minCollateralUsdWad: string; ledger: number; observedAt: string; blockers: string[]; indexer: { borrowApy: number | null; error: string | null };
};
type View = { network: string; spoke: number; market: Market; accounts: Account[]; debtGate: string | null };
type Quote = { xlmNeeded: string; blockers: string[]; projected: { ltvBps: number | null; healthWad: string | null; liquidationPriceWad: string | null } };

const UNIT = 10_000_000n;
export const fmt7 = (raw: string | bigint) => {
  const v = BigInt(raw);
  const frac = (v % UNIT).toString().padStart(7, "0").replace(/0+$/, "");
  return `${v / UNIT}${frac ? `.${frac}` : ""}`;
};
const wad = (v: string | null, dp = 2) => (v === null ? "none" : (Number(BigInt(v) / 10n ** 12n) / 1e6).toFixed(dp));
const ACCOUNT = /^\d+$/;

/** The owner's open Blue Chip account, preferring one that already has debt. */
const pick = (accounts: Account[], spoke: number) => accounts.filter((a) => a.spoke === spoke).sort((a, b) => Number(BigInt(b.debtUsdc) > 0n) - Number(BigInt(a.debtUsdc) > 0n))[0] ?? null;

/**
 * Borrow `usdc` (decimal string) on XOXNO to the owner's own wallet, supplying just enough XLM first
 * for Equora's 35% cap. Every step is a transaction the owner signs. Returns the XOXNO account used.
 */
export async function borrowOnXoxno(usdc: string, sign: (xdr: string) => Promise<string>, say: (s: string) => void) {
  const v = await api<View>("/api/xoxno");
  let acct: Account | null = pick(v.accounts, v.spoke);
  const q = await api<Quote>("/api/xoxno", { action: "quote", borrow: usdc, account: acct?.id });
  if (BigInt(q.xlmNeeded) > 0n) {
    // One XLM over the quote absorbs price moves between the quote and the borrow.
    const xlm = fmt7(BigInt(q.xlmNeeded) + UNIT);
    say(`Sign the supply of ${xlm} XLM to XOXNO…`);
    const s = await api<{ xdr: string }>("/api/xoxno", { action: "supply", amount: xlm, account: acct?.id });
    const done = await api<{ accounts: Account[] }>("/api/xoxno", { action: "confirm", hash: await sign(s.xdr) });
    const prior = acct;
    acct = prior ? done.accounts.find((a) => a.id === prior.id) ?? null : done.accounts.filter((a) => a.spoke === v.spoke && !v.accounts.some((o) => o.id === a.id))[0] ?? null;
  }
  if (!acct || !ACCOUNT.test(acct.id)) throw new Error("Could not find the XOXNO account after supplying XLM.");
  say(`Sign the borrow of ${usdc} USDC to your wallet…`);
  const b = await api<{ xdr: string }>("/api/xoxno", { action: "borrow", account: acct.id, amount: usdc });
  await api("/api/xoxno", { action: "confirm", hash: await sign(b.xdr) });
  return acct.id;
}

/** XOXNO positions on Stellar, read from chain, with owner-signed borrow, repay and withdraw. */
export function XoxnoPanel({ sign, explorer, refreshKey, onChange }: { sign: (xdr: string) => Promise<string>; explorer: (hash: string) => string; refreshKey?: number; onChange?: () => void }) {
  const [v, setV] = useState<View | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; failed?: boolean; tx?: string } | null>(null);
  const [borrow, setBorrow] = useState("");

  const load = useCallback(() => api<View>("/api/xoxno").then((x) => { setV(x); setErr(null); }, (e) => setErr((e as Error).message)), []);
  useEffect(() => { void load(); }, [load, refreshKey]);

  const act = async (fn: () => Promise<string | { text: string; tx?: string }>) => {
    setBusy(true); setMsg(null);
    try { const r = await fn(); setMsg(typeof r === "string" ? { text: r } : r); }
    catch (e) { setMsg({ text: (e as Error).message.split("\n")[0]!, failed: true }); }
    finally { setBusy(false); void load(); onChange?.(); }
  };
  const tx = async (body: Record<string, unknown>) => {
    const { xdr } = await api<{ xdr: string }>("/api/xoxno", body);
    const hash = await sign(xdr);
    await api("/api/xoxno", { action: "confirm", hash });
    return hash;
  };

  if (err) return <section className="mt-10 rounded-3xl border border-line p-5 text-sm"><h2 className="font-display text-xl">XOXNO on Stellar</h2><p className="mt-2 text-danger">{err}</p></section>;
  if (!v) return <section className="mt-10 rounded-3xl border border-line p-5 text-sm text-muted">Reading XOXNO from Stellar…</section>;
  const m = v.market;
  const mine = v.accounts.filter((a) => a.spoke === v.spoke);
  return (
    <section className="mt-10 rounded-3xl border border-line p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-xl">Borrow natively on Stellar (XOXNO)</h2>
        <span className="text-xs text-muted">Stellar {v.network} · Blue Chip · ledger {m.ledger}</span>
      </div>
      <p className="mt-1 text-sm text-muted">XLM collateral, USDC debt, no bridge. Equora keeps debt under 35% of your collateral value, well inside XOXNO's own {m.xlmConfig.ltvBps / 100}% limit. Repay and withdraw are always open.</p>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
        <div><dt className="text-muted">XLM price</dt><dd className="tabular-nums">${wad(m.xlmPrice.priceWad, 4)}</dd></div>
        <div><dt className="text-muted">USDC rate</dt><dd>{m.indexer.borrowApy === null ? "unavailable" : `${(m.indexer.borrowApy * 100).toFixed(2)}% variable`}</dd></div>
        <div><dt className="text-muted">Liquidation at</dt><dd>{m.xlmConfig.liquidationBps / 100}% of XLM value</dd></div>
        <div><dt className="text-muted">Minimum collateral</dt><dd>${wad(m.minCollateralUsdWad)} (LTV-weighted)</dd></div>
      </dl>
      {[...m.blockers, ...(v.debtGate ? [v.debtGate] : [])].map((b) => <p key={b} className="mt-2 text-xs text-caution">{b}</p>)}

      {mine.length === 0 && <p className="mt-4 text-sm text-muted">No XOXNO account yet. Borrowing below supplies the XLM it needs first.</p>}
      {mine.map((a) => {
        const debt = BigInt(a.debtUsdc) > 0n;
        const hf = a.healthWad === null ? null : Number(BigInt(a.healthWad) / 10n ** 14n) / 1e4;
        return (
          <div key={a.id} className="mt-4 rounded-2xl border border-line p-3 text-sm">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">Account {a.id}</span>
              <span className={`text-xs ${a.liquidatable || (hf !== null && hf < 1.2) ? "text-danger" : hf !== null && hf < 1.6 ? "text-caution" : "text-muted"}`}>
                {a.liquidatable ? "Liquidatable now" : hf === null ? "No debt" : `Health ${hf.toFixed(2)}`}
              </span>
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 text-xs sm:grid-cols-4">
              <div><dt className="text-muted">Collateral</dt><dd className="tabular-nums">{fmt7(a.collateralXlm)} XLM (${wad(a.collateralUsdWad)})</dd></div>
              <div><dt className="text-muted">Debt</dt><dd className="tabular-nums">{fmt7(a.debtUsdc)} USDC</dd></div>
            </dl>
            <div className="mt-2 flex flex-wrap gap-2">
              {debt && <button className="btn btn-secondary" disabled={busy} onClick={() => act(async () => ({ text: "Repaid in full. XOXNO refunds anything over the debt.", tx: await tx({ action: "repay", account: a.id, amount: "full" }) }))}>Repay all</button>}
              <button className="btn btn-secondary" disabled={busy || debt} title={debt ? "Repay the debt first" : undefined}
                onClick={() => act(async () => ({ text: "Withdrew all XLM to your wallet.", tx: await tx({ action: "withdraw", account: a.id, amount: "all" }) }))}>Withdraw all XLM</button>
            </div>
          </div>
        );
      })}

      <form className="mt-4 flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); void act(async () => { await borrowOnXoxno(borrow.trim(), sign, (s) => setMsg({ text: s })); setBorrow(""); return `Borrowed ${borrow.trim()} USDC to your Stellar wallet.`; }); }}>
        <label className="text-sm">Borrow USDC<input className="field mt-1 block w-32" inputMode="decimal" value={borrow} onChange={(e) => setBorrow(e.target.value)} placeholder="4" /></label>
        <button className="btn btn-primary" disabled={busy || !borrow.trim() || !!v.debtGate || m.blockers.length > 0}>Supply XLM if needed and borrow</button>
      </form>
      <p className="mt-2 text-[11px] text-muted">Controller {m.controller} · read {new Date(m.observedAt).toLocaleString()} · rate from XOXNO's indexer{m.indexer.error ? ` (unavailable: ${m.indexer.error})` : ""}</p>
      {msg && <p aria-live="polite" className={`mt-2 text-sm ${msg.failed ? "text-danger" : ""}`}>{msg.text}{msg.tx && <> <a className="text-action underline" href={explorer(msg.tx)} target="_blank" rel="noreferrer">Transaction</a></>}</p>}
    </section>
  );
}
