"use client";
import { useState } from "react";
import { api } from "../lib/api";
import { FundingProposal, type Proposal } from "./funding-proposal";

type Card = { type: string; title: string; lines: string[]; accountId?: string; paymentId?: string; proposalId?: string; intentId?: string; txHash?: string; routes?: Proposal["routes"] };
type Turn = { role: "user" | "assistant"; content: string; cards?: Card[]; tools?: { tool: string; ok: boolean }[] };

const PROMPTS = [
  "How much can my agents spend right now?",
  "Can the agent pay 2 USDC to its vendor?",
  "Pay 1 USDC to the first vendor for API usage",
  "Why was my last payment refused?",
  "Pay 7 USDC to the first vendor, how do I fund it?",
  "Open a 5 USDC intent to the first vendor for invoice INV-2048",
  "How do I fund my newest intent?",
  "How healthy is my Base loan?",
];
/** Card styling by type. Only a confirmed receipt is ever shown as PAID. */
const TONE: Record<string, string> = {
  PAID: "border-room/50 bg-room/10", READY_TO_PAY: "border-room/40", OWNER_APPROVAL_REQUIRED: "border-action/60 bg-action/5", AGENT_APPROVAL: "border-caution/60 bg-caution/5",
  PAYMENT_PENDING: "border-line", FUNDING_PROPOSAL: "border-caution/50 bg-caution/5", DENIED: "border-danger/40 bg-danger/5", NEEDS_FUNDS: "border-caution/50 bg-caution/10",
  HIGH_RISK: "border-danger/50 bg-danger/10", DATA_STALE: "border-caution/50", RECOVERY_REQUIRED: "border-caution/60 bg-caution/5", ACCOUNT: "border-line", GRANT: "border-line", RISK: "border-line",
  INTENT: "border-line", INTENT_DRAFT: "border-action/60 bg-action/5", FUNDING_PLAN: "border-caution/50 bg-caution/5", SETTLED: "border-room/50 bg-room/10",
};
const LABEL: Record<string, string> = {
  PAID: "Paid", READY_TO_PAY: "Would pass", OWNER_APPROVAL_REQUIRED: "Needs your approval", AGENT_APPROVAL: "Agent needs your approval", AGENT_STATUS: "Treasury agent", PAYMENT_PENDING: "Pending", DENIED: "Refused",
  NEEDS_FUNDS: "Needs funds", FUNDING_PROPOSAL: "Shortfall: your decision", HIGH_RISK: "High risk", DATA_STALE: "Data stale", RECOVERY_REQUIRED: "Needs recovery", ACCOUNT: "Account", GRANT: "Grant", RISK: "Loan",
  INTENT: "Liquidity intent", INTENT_DRAFT: "Needs your signature", FUNDING_PLAN: "Funding plan: your decision", SETTLED: "Settled",
};

export function AgentChat({ onChange, explorer, sign }: { onChange: () => void; explorer: (hash: string) => string; sign: (xdr: string) => Promise<string> }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [decided, setDecided] = useState<Record<string, string>>({});

  const ask = async (message: string) => {
    if (!message.trim() || busy) return;
    setBusy(true); setError(null); setText("");
    const history = turns.map(({ role, content }) => ({ role, content }));
    setTurns((t) => [...t, { role: "user", content: message }]);
    try {
      const r = await api<{ answer: string; cards: Card[]; tools: Turn["tools"] }>("/api/agent/runs", { message, runKey: crypto.randomUUID(), history });
      setTurns((t) => [...t, { role: "assistant", content: r.answer, cards: r.cards, tools: r.tools }]);
      if (r.cards.some((c) => c.paymentId || c.intentId)) onChange();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  /** The owner opens an intent the agent drafted, with their own wallet signature. */
  const openIntent = async (c: Card) => {
    setBusy(true); setError(null);
    try {
      const { xdr } = await api<{ xdr: string }>(`/api/credit-accounts/${c.accountId}/intents/${c.intentId}/open-drafts`, {});
      const hash = await sign(xdr);
      await api(`/api/credit-accounts/${c.accountId}/intents/${c.intentId}/receipts`, { hash });
      setDecided((d) => ({ ...d, [c.intentId!]: "Opened on Stellar. Fund it in Liquidity intents.", [`${c.intentId}:tx`]: hash }));
      onChange();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  /** The owner's click, not the model, approves a payment. It is then signed with the grant's key. */
  const decide = async (c: Card, action: "execute" | "cancel") => {
    setBusy(true); setError(null);
    try {
      const p = await api<{ status: string; reason: string | null; txHash: string | null }>(`/api/credit-accounts/${c.accountId}/payments/${c.paymentId}/${action}`, {});
      setDecided((d) => ({ ...d, [c.paymentId!]: p.status === "confirmed" ? "Paid." : p.status === "cancelled" ? "Declined." : `${p.status}${p.reason ? `: ${p.reason.toLowerCase().replaceAll("_", " ")}` : ""}` }));
      if (p.txHash) setDecided((d) => ({ ...d, [`${c.paymentId}:tx`]: p.txHash! }));
      onChange();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };

  return (
    <section className="panel mt-10 bg-surface p-6" aria-label="Agent">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-lg font-semibold">Ask the agent</h2>
        <span className="text-xs text-muted">Reads your accounts through typed tools. It can draft payments and intents and settle funded ones within a grant; only you sign anything else.</span>
      </div>
      <div className="mt-4 space-y-4" aria-live="polite">
        {turns.map((t, i) => (
          <div key={i} className={t.role === "user" ? "text-right" : ""}>
            <p className={`inline-block max-w-[85%] rounded-2xl px-4 py-2 text-sm ${t.role === "user" ? "bg-ink text-surface" : "bg-line/40"}`}>{t.content}</p>
            {t.cards?.map((c, k) => (
              <div key={k} className={`enter mt-2 max-w-md rounded-2xl border p-4 text-sm ${TONE[c.type] ?? "border-line"}`}>
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted">{LABEL[c.type] ?? c.type}</p>
                <p className="mt-1 font-medium">{c.title}</p>
                {c.type === "FUNDING_PROPOSAL" && c.accountId && c.paymentId
                  ? <FundingProposal accountId={c.accountId} paymentId={c.paymentId} sign={sign} onDone={onChange} explorer={explorer} />
                  : c.lines.map((l, j) => <p key={j} className="text-muted">{l}</p>)}
                {c.txHash && <a className="mt-1 inline-block text-xs text-action underline" href={explorer(c.txHash)} target="_blank" rel="noreferrer">Transaction</a>}
                {c.type === "INTENT_DRAFT" && c.intentId && (decided[c.intentId] ? (
                  <p className="mt-2 text-sm font-semibold">
                    {decided[c.intentId]}
                    {decided[`${c.intentId}:tx`] && <a className="ml-2 text-xs font-normal text-action underline" href={explorer(decided[`${c.intentId}:tx`]!)} target="_blank" rel="noreferrer">Transaction</a>}
                  </p>
                ) : <button className="btn btn-primary mt-3" disabled={busy} onClick={() => openIntent(c)}>Open intent (you sign)</button>)}
                {(c.type === "AGENT_STATUS" || c.type === "AGENT_APPROVAL") && <a className="mt-2 inline-block text-xs font-semibold underline" href={c.type === "AGENT_APPROVAL" && c.intentId ? `#intent-${c.intentId}` : "#agent"}>{c.type === "AGENT_APPROVAL" ? "Review and fund" : "Open the Treasury agent"}</a>}
                {(c.type === "FUNDING_PLAN" || c.type === "INTENT") && <a className="mt-2 inline-block text-xs font-semibold underline" href="#intents">Review in Liquidity intents</a>}
                {c.type === "OWNER_APPROVAL_REQUIRED" && c.paymentId && (decided[c.paymentId] ? (
                  <p className="mt-2 text-sm font-semibold">
                    {decided[c.paymentId]}
                    {decided[`${c.paymentId}:tx`] && <a className="ml-2 text-xs font-normal text-action underline" href={explorer(decided[`${c.paymentId}:tx`]!)} target="_blank" rel="noreferrer">Transaction</a>}
                  </p>
                ) : (
                  <div className="mt-3 flex gap-2">
                    <button className="btn btn-primary" disabled={busy} onClick={() => decide(c, "execute")}>Approve payment</button>
                    <button className="btn" disabled={busy} onClick={() => decide(c, "cancel")}>Decline</button>
                  </div>
                ))}
              </div>
            ))}
            {t.tools && t.tools.length > 0 && <p className="mt-1 text-[11px] text-muted">Tools: {t.tools.map((x) => `${x.tool}${x.ok ? "" : " (refused)"}`).join(", ")}</p>}
          </div>
        ))}
        {busy && <p className="text-sm text-muted">Thinking…</p>}
      </div>
      {turns.length === 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {PROMPTS.map((p) => <button key={p} className="rounded-full border border-line px-3 py-1.5 text-xs hover:border-action" disabled={busy} onClick={() => ask(p)}>{p}</button>)}
        </div>
      )}
      <form className="mt-4 flex gap-2" onSubmit={(e) => { e.preventDefault(); void ask(text); }}>
        <input className="field flex-1" placeholder="Ask about balances, limits, payments or your loan" maxLength={500} value={text} onChange={(e) => setText(e.target.value)} aria-label="Message to the agent" />
        <button className="btn btn-primary" disabled={busy || !text.trim()}>Send</button>
      </form>
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}
    </section>
  );
}
