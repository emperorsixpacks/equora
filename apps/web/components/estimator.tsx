"use client";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Row } from "./compare";
import { TokenIcon } from "./token";

const MAX_LTV = 35;
const usd = (v: number, digits = 2) => `$${v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const num = (v: number, digits = 2) => v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });

/**
 * The landing page's hero widget, in the spirit of a swap box: choose collateral and an amount, see the USDC you
 * could take to Stellar. Pure arithmetic on live prices and rates; nothing here signs, prepares or stores anything.
 */
export function Estimator({ rows, signedIn, onConnect, onOpen }: { rows: Row[] | null; signedIn: boolean; onConnect: () => void; onOpen: (href: string) => void }) {
  const usable = useMemo(() => (rows ?? []).filter((r) => r.price && r.apy !== null && r.soldAt).sort((a, b) => a.apy! - b.apy!), [rows]);
  const [id, setId] = useState<string | null>(null);
  const [amount, setAmount] = useState("10");
  const [ltv, setLtv] = useState(25);
  const r = usable.find((x) => x.id === id) ?? usable[0] ?? null;

  const qty = Math.max(0, Number(amount.replace(/,/g, "")) || 0);
  const value = r ? qty * r.price! : 0;
  const borrow = (value * ltv) / 100;
  const monthly = r ? (borrow * r.apy!) / 100 / 12 : 0;
  const fall = r ? Math.max(0, (1 - ltv / r.soldAt!) * 100) : 0;
  const fill = (ltv / MAX_LTV) * 100;

  return (
    <div className="relative rounded-[1.75rem] border border-white/10 bg-white/[0.06] p-2 shadow-[0_40px_120px_-30px_rgb(0_82_255/0.6)] backdrop-blur-xl">
      <div className="rounded-[1.4rem] bg-surface p-2 text-left text-ink">
        <div className="flex items-center justify-between px-3 pb-2 pt-2">
          <p className="font-display text-lg font-semibold">Borrow</p>
          <p className="flex items-center gap-1.5 text-xs font-semibold text-room">
            <span className="relative flex size-1.5"><span className="absolute inline-flex size-full animate-ping rounded-full bg-room opacity-60 motion-reduce:hidden" /><span className="relative inline-flex size-1.5 rounded-full bg-room" /></span>
            Live prices
          </p>
        </div>

        <div className="rounded-2xl bg-ground p-4">
          <label htmlFor="est-amount" className="text-sm text-muted">You put up</label>
          <div className="mt-1 flex items-center gap-3">
            <input id="est-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ""))}
              className="min-w-0 flex-1 bg-transparent font-display text-4xl font-light tracking-tight outline-none" aria-describedby="est-value" />
            <TokenSelect rows={usable} current={r} onPick={setId} />
          </div>
          <p id="est-value" className="mt-1 text-sm text-muted">{r ? `≈ ${usd(value)} of ${r.exposure}` : "Reading markets…"}</p>
        </div>

        <div className="relative z-10 -my-3 flex justify-center" aria-hidden="true">
          <span className="grid size-10 place-items-center rounded-xl border-4 border-surface bg-ground text-muted">
            <svg viewBox="0 0 20 20" className="size-4"><path d="M10 4v12m0 0-4.5-4.5M10 16l4.5-4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </span>
        </div>

        <div className="rounded-2xl border border-line p-4">
          <p className="text-sm text-muted">You get on Stellar</p>
          <div className="mt-1 flex items-center gap-3">
            <p className="min-w-0 flex-1 truncate font-display text-4xl font-light tracking-tight" aria-live="polite">{num(borrow)}</p>
            <span className="inline-flex items-center gap-2 rounded-full bg-ground py-1.5 pl-1.5 pr-3 text-sm font-semibold">
              <span className="grid size-6 place-items-center rounded-full bg-[#2775ca] text-[10px] font-bold text-white" aria-hidden="true">$</span>USDC
            </span>
          </div>
          <div className="mt-4">
            <div className="flex items-center justify-between text-sm">
              <label htmlFor="est-ltv" className="text-muted">Borrow {ltv}% of its value</label>
              <span className="text-xs text-muted">Equora stops at {MAX_LTV}%</span>
            </div>
            <input id="est-ltv" type="range" min={5} max={MAX_LTV} step={1} value={ltv} onChange={(e) => setLtv(Number(e.target.value))}
              className="est-range mt-2 w-full" style={{ "--fill": `${fill}%` } as React.CSSProperties} />
          </div>
        </div>

        <dl className="grid grid-cols-3 gap-2 px-3 py-4 text-sm">
          <div><dt className="text-xs text-muted">Rate</dt><dd className="font-semibold">{r ? `${num(r.apy!)}%` : "—"} <span className="font-normal text-muted">a year</span></dd></div>
          <div><dt className="text-xs text-muted">Interest</dt><dd className="font-semibold">{usd(monthly)} <span className="font-normal text-muted">a month</span></dd></div>
          <div><dt className="text-xs text-muted">Safe until a</dt><dd className="font-semibold">{num(fall, 0)}% <span className="font-normal text-muted">price fall</span></dd></div>
        </dl>

        {signedIn ? (
          <button type="button" onClick={() => r && onOpen(r.href)} className="btn btn-primary min-h-14 w-full rounded-2xl text-base">Borrow against {r?.symbol ?? "it"}</button>
        ) : (
          <button type="button" onClick={onConnect} aria-haspopup="dialog" className="btn btn-primary min-h-14 w-full rounded-2xl text-base">Connect wallets to borrow</button>
        )}
        <p className="px-3 pb-2 pt-3 text-center text-xs text-muted">
          {r ? <>{r.protocol} on {r.chain} → Circle CCTP → Stellar. </> : null}An estimate from live data; the pilot caps loans at 25 USDC for now.
        </p>
      </div>
    </div>
  );
}

function TokenSelect({ rows, current, onPick }: { rows: Row[]; current: Row | null; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const list = useId();
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", away); document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", esc); };
  }, [open]);
  return (
    <div ref={box} className="relative shrink-0">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-controls={list} aria-label={current ? `Collateral: ${current.symbol} on ${current.chain}. Change` : "Choose collateral"}
        className="inline-flex items-center gap-2 rounded-full bg-surface py-1.5 pl-1.5 pr-3 text-sm font-semibold shadow-sm ring-1 ring-line transition hover:ring-ink/30">
        {current ? <TokenIcon symbol={current.symbol} exposure={current.exposure} chain={current.chain} size={26} /> : <span className="skeleton size-[26px] rounded-full text-ink" />}
        {current?.symbol ?? "…"}
        <svg viewBox="0 0 20 20" className={`size-4 text-muted transition-transform ${open ? "rotate-180" : ""}`} aria-hidden="true"><path d="m5 8 5 5 5-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && (
        <ul id={list} role="listbox" aria-label="Collateral" className="dialog-in absolute right-0 top-full z-30 mt-2 max-h-80 w-72 overflow-y-auto rounded-2xl border border-line bg-surface p-1.5 shadow-[0_30px_60px_-20px_rgb(10_22_51/0.45)]">
          {rows.map((x) => (
            <li key={x.id} role="option" aria-selected={x.id === current?.id}>
              <button type="button" onClick={() => { onPick(x.id); setOpen(false); }}
                className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-ground ${x.id === current?.id ? "bg-ground" : ""}`}>
                <TokenIcon symbol={x.symbol} exposure={x.exposure} chain={x.chain} size={32} />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold">{x.symbol}</span>
                  <span className="block truncate text-xs text-muted">{x.exposure} · {x.protocol} on {x.chain}</span>
                </span>
                <span className="text-right text-sm">{num(x.apy!)}%</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
