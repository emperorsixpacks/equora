"use client";
import { useEffect, useState } from "react";
import { useSession } from "../lib/session";

type Alert = { severity: "danger" | "caution" | "info"; code: string; title: string; detail: string };
const TONE = { danger: "bg-danger/10 text-danger", caution: "bg-caution/10 text-caution", info: "bg-ground" };

export function RiskPanel({ owner, route, verified, version }: { owner: string; route: string; verified: boolean; version: string }) {
  const { openWallets } = useSession();
  const [alerts, setAlerts] = useState<Alert[] | null>(null);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let current = true;
    // Room to fall has its own panel above.
    fetch(`/api/risk?route=${encodeURIComponent(route)}&owner=${owner}`).then((r) => (r.ok ? r.json() : null)).then((a: Alert[] | null) => current && setAlerts(a && a.filter((x) => x.code !== "price-buffer")), () => current && setAlerts(null));
    return () => { current = false; };
  }, [owner, route, version]);
  useEffect(() => { setAnswer(null); }, [owner, route]);

  async function ask(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setAnswer(null);
    try {
      const res = await fetch("/api/assistant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question, route }) });
      const data = await res.json();
      setAnswer(res.ok ? { text: data.answer } : { text: data.error, failed: true });
    } catch { setAnswer({ text: "Could not reach the server.", failed: true }); }
    finally { setBusy(false); }
  }

  return (
    <section className="rounded-[2rem] border border-line bg-surface p-6" aria-labelledby="risk">
      <h2 id="risk" className="text-xl font-medium">Warnings and questions</h2>
      {alerts === null ? <p className="mt-3 text-muted">Warnings could not be read yet.</p>
        : alerts.length === 0 ? <p className="mt-3 text-muted">No warnings right now.</p>
        : (
          <ul className="mt-3 space-y-3">
            {alerts.map((a) => (
              <li key={a.code} className={`enter rounded-xl px-4 py-3 ${TONE[a.severity]}`}>
                <p className="font-semibold">{a.title}</p>
                <p className="text-sm text-muted">{a.detail}</p>
              </li>
            ))}
          </ul>
        )}

      <form className="mt-6 flex flex-wrap items-end gap-3" onSubmit={ask}>
        <label className="min-w-0 flex-1 text-sm text-muted">Ask about your loan
          <input className="field" maxLength={500} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="What happens if the price drops 20%?" />
        </label>
        <button className="btn btn-secondary" disabled={!verified || busy || !question.trim()}>{busy ? "Asking…" : "Ask"}</button>
      </form>
      {!verified && <p className="mt-2 text-sm text-muted"><button type="button" className="font-semibold text-action underline" onClick={openWallets}>Sign in with your wallets</button> to ask a question.</p>}
      <div aria-live="polite">
        {answer && (answer.failed
          ? <p className="mt-3 text-sm text-danger">{answer.text}</p>
          : <><p className="mt-3 max-w-2xl whitespace-pre-wrap">{answer.text}</p><p className="mt-1 text-sm text-muted">Written by AI and can be wrong. It cannot move funds. The figures on this page come from the chain.</p></>)}
      </div>
    </section>
  );
}
