"use client";
import { useEffect, useState } from "react";

type Alert = { severity: "danger" | "caution" | "info"; code: string; title: string; detail: string };
const TONE = { danger: "border-danger", caution: "border-caution", info: "border-line" };

export function RiskPanel({ owner, verified, version }: { owner: string; verified: boolean; version: string }) {
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    fetch(`/api/risk?owner=${owner}`).then((r) => (r.ok ? r.json() : null)).then((a) => current && setAlerts(a), () => current && setAlerts(null));
    return () => { current = false; };
  }, [owner, version]);
  useEffect(() => { setAnswer(null); }, [owner]);

  async function ask(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setAnswer(null);
    try {
      const res = await fetch("/api/assistant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question }) });
      const data = await res.json();
      setAnswer(res.ok ? { text: data.answer } : { text: data.error, failed: true });
    } catch { setAnswer({ text: "Could not reach the server.", failed: true }); }
    finally { setBusy(false); }
  }

  return (
    <section className="mt-10">
      <h2 className="text-lg font-semibold">Risk</h2>
      {alerts === null ? <p className="mt-3 text-muted">Risk could not be read yet.</p>
        : alerts.length === 0 ? <p className="mt-3 text-muted">No debt, so nothing can be liquidated.</p>
        : (
          <ul className="mt-3 space-y-3">
            {alerts.map((a) => (
              <li key={a.code} className={`border-l-4 pl-3 ${TONE[a.severity]}`}>
                <p className="font-semibold">{a.title}</p>
                <p className="text-sm text-muted">{a.detail}</p>
              </li>
            ))}
          </ul>
        )}

      <form className="mt-6 flex flex-wrap items-end gap-3" onSubmit={ask}>
        <label className="min-w-0 flex-1 text-sm text-muted">Ask about your loan
          <input className="mt-1 min-h-11 w-full border border-line bg-surface px-3 text-ink" maxLength={500} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="What happens if the price drops 20%?" />
        </label>
        <button className="min-h-11 border border-ink px-4 text-sm font-semibold" disabled={!verified || busy || !question.trim()}>{busy ? "Asking…" : "Ask"}</button>
      </form>
      {!verified && <p className="mt-2 text-sm text-muted">Verify your wallets to ask a question.</p>}
      <div aria-live="polite">
        {answer && (answer.failed
          ? <p className="mt-3 text-sm text-danger">{answer.text}</p>
          : <><p className="mt-3 max-w-2xl whitespace-pre-wrap">{answer.text}</p><p className="mt-1 text-sm text-muted">Written by AI and can be wrong. It cannot move funds. The figures above come from the chain.</p></>)}
      </div>
    </section>
  );
}
