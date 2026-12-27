"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { FundingProposal } from "./funding-proposal";

type Action = { kind: string; label: string; target?: string; href?: string } | null;
type Finding = {
  key: string; severity: "danger" | "caution" | "info"; code: string; title: string; detail: string;
  source: { kind: string; id: string; label: string }; action: Action; firstSeen: string; lastSeen: string; resolvedAt: string | null;
};
type Source = { kind: string; label: string; ok: boolean; error?: string };
type Position = { id: string; collateralXlm: string; debtUsdc: string; healthWad: string | null; ltvBps: string | null; stress: { dropBps: string; healthWad: string | null; liquidatable: boolean; repayToSurvive: string }[] };
type Run = { at: string } | null;
type Report = { findings: Finding[]; sources?: Source[]; positions?: Position[]; recovered?: { kind: string; from: string; to: string; reason: string }[]; checkedAt?: string; lastWorkerRun: Run; lastCheck?: Run };

const TONE = { danger: "border-danger/50 bg-danger/5", caution: "border-caution/50 bg-caution/5", info: "border-line" } as const;
const LABEL = { danger: "Act now", caution: "Check", info: "Note" } as const;
const health = (w: string | null) => (w === null ? "no debt" : (Number(BigInt(w) / 10n ** 14n) / 1e4).toFixed(2));
const usdc = (raw: string) => (Number(raw) / 1e7).toFixed(2);
const when = (iso: string) => new Date(iso).toLocaleTimeString();

/**
 * What the risk monitor found across credit accounts, XOXNO, Base and the bridge, with the owner's
 * next step for each. Checking reads the chain and settles only what is safe; nothing here borrows,
 * and every money-moving step is a transaction the owner signs.
 */
export function MonitorPanel({ sign, explorer, onChange }: { sign: (xdr: string) => Promise<string>; explorer: (hash: string) => string; onChange?: () => void }) {
  const [r, setR] = useState<Report | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; failed?: boolean; tx?: string } | null>(null);
  const [funding, setFunding] = useState<string | null>(null);

  const check = useCallback(async () => {
    setBusy(true);
    try { setR(await api<Report>("/api/monitor", {})); } catch (e) { setMsg({ text: (e as Error).message, failed: true }); } finally { setBusy(false); }
  }, []);
  useEffect(() => { api<Report>("/api/monitor").then(setR, () => {}).finally(() => void check()); }, [check]);

  const act = async (fn: () => Promise<string | { text: string; tx?: string }>) => {
    setBusy(true); setMsg(null);
    try { const out = await fn(); setMsg(typeof out === "string" ? { text: out } : out); }
    catch (e) { setMsg({ text: (e as Error).message.split("\n")[0]!, failed: true }); }
    finally { setBusy(false); onChange?.(); void check(); }
  };
  const xoxnoTx = async (body: Record<string, unknown>) => {
    const { xdr } = await api<{ xdr: string }>("/api/xoxno", body);
    const hash = await sign(xdr);
    await api("/api/xoxno", { action: "confirm", hash });
    return hash;
  };
  const run = (f: Finding) => {
    const a = f.action!;
    const account = f.key.split(":")[1]!;
    switch (a.kind) {
      case "approve_payment": {
        const [acct, pay] = a.target!.split("/");
        return act(async () => {
          const p = await api<{ status: string; reason: string | null; txHash: string | null }>(`/api/credit-accounts/${acct}/payments/${pay}/execute`, {});
          return { text: p.status === "confirmed" ? "Paid after a fresh check." : `Payment ${p.status}${p.reason ? `: ${p.reason.toLowerCase().replaceAll("_", " ")}` : ""}.`, tx: p.txHash ?? undefined };
        });
      }
      case "fund_payment": return setFunding(funding === a.target ? null : a.target!);
      case "xoxno_repay": return act(async () => ({ text: "Repaid in full on XOXNO.", tx: await xoxnoTx({ action: "repay", account: a.target, amount: "full" }) }));
      case "xoxno_withdraw": return act(async () => ({ text: "Withdrew all XLM from XOXNO.", tx: await xoxnoTx({ action: "withdraw", account: a.target, amount: "all" }) }));
      case "revoke": return act(async () => {
        const base = `/api/credit-accounts/${account}/grants/${a.target}`;
        const d = await api<{ xdr: string }>(`${base}/revoke-drafts`, {});
        const hash = await sign(d.xdr);
        await api(`${base}/revoke-confirm`, { hash });
        return { text: "Grant revoked on chain.", tx: hash };
      });
      case "reconcile": return void check();
      default: return undefined;
    }
  };

  const open = r?.findings.filter((f) => !f.resolvedAt) ?? [];
  const resolved = r?.findings.filter((f) => f.resolvedAt) ?? [];
  const failed = r?.sources?.filter((s) => !s.ok) ?? [];
  return (
    <section className="mt-10 rounded-3xl border border-line p-5" aria-labelledby="risk-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="risk-title" className="font-display text-xl">Risk and recovery</h2>
        <button className="btn btn-secondary" disabled={busy} onClick={() => void check()}>{busy ? "Checking…" : "Check now"}</button>
      </div>
      <p className="mt-1 text-xs text-muted">
        Rule-based checks of your accounts, grants, payments, XOXNO, Base and bridge transfers. No AI is involved, and nothing is borrowed, repaid or sold for you.
        {r?.checkedAt && <> Checked {when(r.checkedAt)}.</>} {r?.lastWorkerRun ? <>Background monitor last ran {when(r.lastWorkerRun.at)}.</> : <>The background monitor has not run for you yet.</>}
      </p>
      {failed.length > 0 && <p className="mt-2 text-xs text-caution">Could not read: {failed.map((s) => s.label).join(", ")}. Nothing from those is assumed.</p>}
      {r?.recovered && r.recovered.length > 0 && <p className="mt-2 text-xs">Settled safely: {r.recovered.map((x) => `${x.kind} ${x.from} → ${x.to}`).join("; ")}.</p>}

      {r && open.length === 0 && <p className="mt-4 text-sm text-muted">Nothing needs your attention.</p>}
      <ul className="mt-3 space-y-2">
        {open.map((f) => (
          <li key={f.key} className={`rounded-2xl border p-3 text-sm ${TONE[f.severity]}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium">{f.title}</span>
              <span className="text-xs text-muted">{LABEL[f.severity]} · {f.source.label} · since {when(f.firstSeen)}</span>
            </div>
            <p className="mt-1 text-xs">{f.detail}</p>
            {f.action && (f.action.href
              ? <a className="btn btn-secondary mt-2 inline-flex" href={f.action.href}>{f.action.label}</a>
              : f.action.kind !== "open" && <button className="btn btn-secondary mt-2" disabled={busy} onClick={() => run(f)}>{f.action.label}</button>)}
            {f.action?.kind === "fund_payment" && funding === f.action.target && (() => {
              const [acct, pay] = f.action.target.split("/");
              return <FundingProposal accountId={acct!} paymentId={pay!} sign={sign} explorer={explorer} onDone={() => { onChange?.(); void check(); }} />;
            })()}
          </li>
        ))}
      </ul>

      {r?.positions?.filter((p) => p.stress.length > 0).map((p) => (
        <div key={p.id} className="mt-4 text-xs">
          <p className="font-medium">XOXNO account {p.id}: {usdc(p.debtUsdc)} USDC debt, health {health(p.healthWad)}{p.ltvBps ? `, ${(Number(p.ltvBps) / 100).toFixed(1)}% of collateral value` : ""}</p>
          <table className="mt-1 w-full max-w-md text-left tabular-nums">
            <caption className="text-left text-muted">Hypothetical XLM price falls, everything else held still. Not a forecast.</caption>
            <thead className="text-muted"><tr><th className="font-normal">XLM falls</th><th className="font-normal">Health</th><th className="font-normal">Repay to stay clear</th></tr></thead>
            <tbody>{p.stress.map((s) => (
              <tr key={s.dropBps} className={s.liquidatable ? "text-danger" : ""}><td>{Number(s.dropBps) / 100}%</td><td>{health(s.healthWad)}</td><td>{s.repayToSurvive === "0" ? "nothing" : `${usdc(s.repayToSurvive)} USDC`}</td></tr>
            ))}</tbody>
          </table>
        </div>
      ))}
      {resolved.length > 0 && (
        <details className="mt-4 text-xs text-muted"><summary className="cursor-pointer">Resolved in the last day ({resolved.length})</summary>
          <ul className="mt-1">{resolved.map((f) => <li key={f.key}>· {f.title} (resolved {when(f.resolvedAt!)})</li>)}</ul>
        </details>
      )}
      {msg && <p aria-live="polite" className={`mt-2 text-sm ${msg.failed ? "text-danger" : ""}`}>{msg.text}{msg.tx && <> <a className="text-action underline" href={explorer(msg.tx)} target="_blank" rel="noreferrer">Transaction</a></>}</p>}
    </section>
  );
}
