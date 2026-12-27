"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { api } from "../lib/api";
import { borrowOnXoxno } from "./xoxno-panel";

type Route = {
  id: string; label: string; settlement: "WALLET" | "NATIVE_STELLAR" | "CCTP"; network: string; netToAccount: string; gross: string | null; fees: string;
  borrowApy: number | null; interest30d: string | null; steps: string[]; risks: string[]; blockers: string[]; inApp: boolean; source: string; observedAt: string;
};
export type Proposal = { id: string; payment: string; shortfall: string; status: string; expiresAt: string; routes: Route[]; note: string; fundTx: string | null };

const KIND: Record<Route["settlement"], string> = { WALLET: "Your funds", NATIVE_STELLAR: "Native Stellar loan", CCTP: "Loan + CCTP bridge" };
const PAGE: Record<string, string> = { "base-morpho": "/dashboard", "solana-kamino": "/solana" };
const pct = (x: number | null) => (x === null ? "none" : `${(x * 100).toFixed(2)}% variable`);

/**
 * A shortfall and every way to cover it, for the owner. Funding from the owner's wallet is done here:
 * an exact deposit they sign, then the payment is checked again and sent. A XOXNO loan on the same
 * Stellar network can be taken here too, each step signed by the owner; bridged loans happen on their
 * own pages.
 */
export function FundingProposal({ accountId, paymentId, initial, sign, onDone, explorer }: {
  accountId: string; paymentId: string; initial?: Proposal; sign: (xdr: string) => Promise<string>; onDone: () => void; explorer: (hash: string) => string;
}) {
  const [p, setP] = useState<Proposal | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; failed?: boolean; tx?: string } | null>(null);
  const base = `/api/credit-accounts/${accountId}`;

  useEffect(() => {
    if (initial) return;
    api<Proposal>(`${base}/payments/${paymentId}/funding-proposals`, {}).then(setP, (e) => setMsg({ text: e.message, failed: true }));
  }, [base, paymentId, initial]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (e) { setMsg({ text: (e as Error).message.split("\n")[0]!, failed: true }); }
    finally { setBusy(false); onDone(); }
  };
  const fundAndPay = () => act(() => fundAndPayInner());
  const fundAndPayInner = async () => {
    const d = await api<{ xdr: string; amount: string }>(`${base}/proposals/${p!.id}/deposit-drafts`, {});
    const hash = await sign(d.xdr);
    setP(await api<Proposal>(`${base}/proposals/${p!.id}/funded`, { hash }));
    // The payment is checked against the live contract again before the grant key signs it.
    const paid = await api<{ status: string; reason: string | null; txHash: string | null }>(`${base}/payments/${paymentId}/execute`, {});
    setMsg(paid.status === "confirmed"
      ? { text: `Deposited ${d.amount} USDC and paid with the agent's key.`, tx: paid.txHash ?? undefined }
      : { text: `Deposited ${d.amount} USDC. Payment ${paid.status}${paid.reason ? `: ${paid.reason.toLowerCase().replaceAll("_", " ")}` : ""}.`, failed: paid.status !== "confirmed" });
  };
  /** XOXNO, same network: supply XLM if needed, borrow the shortfall to the wallet, then the same deposit-and-pay. */
  const borrowAndPay = () => act(async () => {
    await borrowOnXoxno(p!.shortfall, sign, (text) => setMsg({ text }));
    await fundAndPayInner();
  });
  const decline = () => act(async () => { setP(await api<Proposal>(`${base}/proposals/${p!.id}/decline`, {})); setMsg({ text: "Declined. The payment request is cancelled." }); });

  if (!p) return msg ? <p className="text-sm text-danger">{msg.text}</p> : <p className="text-sm text-muted">Comparing funding routes…</p>;
  const open = p.status === "open" && Date.parse(p.expiresAt) > Date.now();
  return (
    <div className="mt-3 space-y-2">
      <p className="text-sm">The account is <b>{p.shortfall} USDC</b> short for this payment. {p.note}</p>
      {p.routes.map((r) => {
        const usable = r.blockers.length === 0;
        return (
          <details key={r.id} className={`rounded-2xl border p-3 text-sm ${usable ? "border-room/50" : "border-line opacity-80"}`} open={usable && r.id === "wallet"}>
            <summary className="flex cursor-pointer flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">{r.label}</span>
              <span className="text-xs text-muted">{KIND[r.settlement]} · {usable ? "available" : "not available"}</span>
            </summary>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
              <div><dt className="text-muted">Reaches account</dt><dd className="tabular-nums">{r.netToAccount} USDC</dd></div>
              <div><dt className="text-muted">{r.settlement === "WALLET" ? "Deposit" : "Borrow"}</dt><dd className="tabular-nums">{r.gross ?? "?"} USDC</dd></div>
              <div><dt className="text-muted">Fees</dt><dd className="tabular-nums">{r.fees} USDC</dd></div>
              <div><dt className="text-muted">Rate</dt><dd>{pct(r.borrowApy)}{r.interest30d ? ` (~${Number(r.interest30d).toFixed(4)} / 30d)` : ""}</dd></div>
            </dl>
            {r.blockers.length > 0 && <ul className="mt-2 list-disc pl-4 text-xs text-caution">{r.blockers.map((b) => <li key={b}>{b}</li>)}</ul>}
            <ol className="mt-2 list-decimal pl-4 text-xs text-muted">{r.steps.map((s) => <li key={s}>{s}</li>)}</ol>
            <ul className="mt-1 text-xs text-muted">{r.risks.map((s) => <li key={s}>· {s}</li>)}</ul>
            <p className="mt-1 text-[11px] text-muted">{r.network} · {r.source} · {new Date(r.observedAt).toLocaleString()}</p>
            {open && usable && r.id === "wallet" && <button className="btn btn-primary mt-2" disabled={busy} onClick={fundAndPay}>Deposit {r.gross} USDC and pay</button>}
            {open && usable && r.id === "xoxno" && <button className="btn btn-primary mt-2" disabled={busy} onClick={borrowAndPay}>Borrow {r.gross} USDC on XOXNO and pay</button>}
            {open && usable && PAGE[r.id] && <Link className="btn mt-2 inline-block" href={PAGE[r.id]!}>Open the borrowing page</Link>}
          </details>
        );
      })}
      {open && <button className="text-sm text-muted underline" disabled={busy} onClick={decline}>Decline and cancel the payment</button>}
      {!open && p.status === "open" && <p className="text-xs text-caution">These quotes expired. Reopen to refresh them.</p>}
      {p.status === "funded" && p.fundTx && <p className="text-xs"><a className="text-action underline" href={explorer(p.fundTx)} target="_blank" rel="noreferrer">Top-up transaction</a></p>}
      {msg && <p aria-live="polite" className={`text-sm ${msg.failed ? "text-danger" : ""}`}>{msg.text}{msg.tx && <> <a className="text-action underline" href={explorer(msg.tx)} target="_blank" rel="noreferrer">Transaction</a></>}</p>}
    </div>
  );
}
