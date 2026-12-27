"use client";
import { useCallback, useEffect, useState } from "react";
import { api, short } from "../lib/api";
import { useSession } from "../lib/session";

type Step = { at: string; action: string; occurrence?: string; ok: boolean; detail: string; tx?: string };
type Occurrence = { id: string; seq: number; dueAt: string; status: string; reason: string | null; intent: string | null; updatedAt: string; amount: string | null; amountSetAt: string | null };
type Obligation = {
  id: string; label: string; recipient: string; amount: string; variable: boolean; grant: string; firstDueAt: string; intervalDays: number | null; maxOccurrences: number;
  leadMinutes: number; graceMinutes: number; status: string; approvedAt: string | null; occurrences: Occurrence[];
};
type Approval = {
  id: string; status: string; intent: string; plan: string; createdAt: string; resolvedAt: string | null;
  obligation: string; missing: string; deadline: number; recommended: string | null; note: string;
  options: { id: string; newDebt: string; leavesMissing: string; executable: boolean; legs: string[] }[];
};
type Policy = { id: string; revision: number; approvedAt: string; cashTarget: string; maxPayment: string; maxNewDebt: string; routes: string[]; autoOpen: boolean; autoReserve: boolean; autoSettle: boolean; intervalSecs: number };
type Report = {
  day: string; createdAt: string;
  report: {
    actual: { balance: string; reserved: string; floor: string; free: string };
    obligations: { upcoming: number; remainingDue: string; shortfall: string; cashTargetTopUp: string };
    settled: { amount: string; tx: string | null; purpose: string | null }[]; actions: { action: string; tx: string; detail: string }[]; openApprovals: number; note: string;
  };
};
type View = {
  network: string;
  state: { enabled: boolean; nextRunAt: string | null; lastRunAt: string | null; lastOutcome: string | null; running: boolean; wakeReason: string | null; paused: boolean | null; degraded: string[] };
  alerts: { id: string; kind: string; severity: "info" | "warning" | "danger"; title: string; detail: string; firstAt: string; lastAt: string; seen: number; resolvedAt: string | null }[];
  policy: Policy | null;
  authority: { grant: string; label: string; grantId: number | null; status: string; actions: string[]; legacy: boolean; validUntil: number | null; maxPerPayment: string | null; windowLeft: string | null }[];
  obligations: Obligation[]; approvals: Approval[];
  runs: { id: string; trigger: string; outcome: string | null; startedAt: string; ms: number | null; steps: Step[] | null }[];
  reports: Report[];
};
type GrantLite = { id: string; label: string; status: string; onChain: null | { recipients: { address: string; label: string | null }[] } };

const OUTCOME: Record<string, string> = {
  ACTED: "Took action", NO_ACTION: "Nothing to do", WAIT_OWNER: "Waiting for you", BLOCKED: "Blocked", NO_POLICY: "No policy", FENCED: "Handed over", FAILED_RECOVERABLE: "Failed, will retry", LEASED_ELSEWHERE: "Already running", AGENT_OFF: "Stopped",
};
/** Why the agent is degraded, and what fixes it. */
const DEGRADED: Record<string, string> = {
  CLOCK_STOPPED: "Its clock has not run on time. The scheduler may be down; nothing new happens until it returns.",
  LAST_RUN_FAILED: "Its last run failed. It retries on schedule.",
  RUN_INTERRUPTED: "A run stopped part way. The next run re-reads the chain before doing anything.",
  CHAIN_UNREADABLE: "Stellar could not be read just now, so it acts on nothing.",
  ACCOUNT_PAUSED: "The account is paused on chain, so the agent's key can do nothing until you resume.",
  NO_LIVE_GRANT: "No live grant lets it settle. Give it a grant with open, reserve and settle.",
};
const OCC: Record<string, string> = { scheduled: "Scheduled", open: "Open", settled: "Paid", closed: "Closed", blocked: "Blocked", skipped: "Skipped" };
const OCC_TONE: Record<string, string> = { settled: "border-room bg-room text-white", blocked: "border-danger text-danger", open: "border-ink bg-stellar" };
const time = (s: string | number) => new Date(typeof s === "number" ? s * 1000 : s).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const ago = (s: string) => {
  const m = Math.round((Date.now() - Date.parse(s)) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : time(s);
};
const pretty = (code: string | null) => (code ? code.toLowerCase().replaceAll("_", " ") : "");
/** Default due time: an hour from now, as a datetime-local value in the viewer's zone. */
const soon = () => { const t = new Date(Date.now() + 60 * 60_000); t.setSeconds(0, 0); return new Date(t.getTime() - t.getTimezoneOffset() * 60_000).toISOString().slice(0, 16); };

export function AgentConsole({ accountId, grants, known, explorer, onChange, setPaused }: {
  accountId: string; grants: GrantLite[]; known: { label: string; address: string }[]; explorer: (hash: string) => string; onChange: () => void;
  /** Pauses or resumes every agent on chain, signed in the owner's wallet. */
  setPaused: (paused: boolean) => Promise<boolean>;
}) {
  const { signStellarMessage } = useSession();
  const base = `/api/credit-accounts/${accountId}`;
  const [v, setV] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; failed?: boolean } | null>(null);
  const load = useCallback(async () => {
    try { setV(await api<View>(`${base}/agent`)); } catch (e) { setMsg({ text: (e as Error).message, failed: true }); }
  }, [base]);
  useEffect(() => { void load(); const t = setInterval(load, 10_000); return () => clearInterval(t); }, [load]);

  const act = async (fn: () => Promise<string>) => {
    setBusy(true); setMsg(null);
    try { setMsg({ text: await fn() }); } catch (e) { setMsg({ text: (e as Error).message.split("\n")[0]!, failed: true }); }
    finally { setBusy(false); await load(); onChange(); }
  };
  /** Draft on the server, sign the exact text in the owner's Stellar wallet, confirm. Signs no transaction. */
  const signText = async (draftPath: string, body: object, confirm: (d: { draft: string }) => [string, object]) => {
    const d = await api<{ draft: string; message: string }>(`${base}/${draftPath}`, body);
    const signature = await signStellarMessage(d.message);
    const [path, extra] = confirm(d);
    await api(`${base}/${path}`, { ...extra, signature });
  };

  if (!v) return <p className="text-muted">{msg?.text ?? "Loading the agent…"}</p>;
  const s = v.state;
  const capable = v.authority.filter((a) => a.status === "active" && !a.legacy && a.actions.includes("settle"));
  const open = v.approvals.filter((a) => a.status === "open");
  const report = v.reports[0]?.report;

  return (
    <div className="space-y-8">
      {msg && <p role="status" className={`text-sm font-semibold ${msg.failed ? "text-danger" : ""}`}>{msg.text}</p>}

      <div className="panel grid gap-5 bg-surface p-5 md:grid-cols-[1fr_auto] md:items-center">
        <div>
          <p className="flex items-center gap-2 text-lg font-black">
            <span aria-hidden="true" className={`inline-block size-3 rounded-full ${s.enabled ? (s.running ? "animate-pulse bg-caution" : s.degraded.length ? "bg-danger" : "bg-room") : "bg-ink/30"}`} />
            {s.enabled ? (s.running ? "Running a cycle" : s.degraded.length ? "On, degraded" : "On") : "Off"}
          </p>
          <p className="mt-1 text-sm text-muted">
            {s.lastRunAt ? <>Last run {ago(s.lastRunAt)}: {OUTCOME[s.lastOutcome ?? ""] ?? pretty(s.lastOutcome)}. </> : "Has not run yet. "}
            {s.enabled && s.nextRunAt && <>Next run {time(s.nextRunAt)}{s.wakeReason ? `, sooner because of ${pretty(s.wakeReason)}` : ""}.</>}
          </p>
          {s.enabled && s.degraded.length > 0 && <ul className="mt-2 space-y-0.5 text-sm text-danger">{s.degraded.map((d) => <li key={d}>{DEGRADED[d] ?? pretty(d)}</li>)}</ul>}
          <p className="mt-1 text-xs text-muted">Stop agent stops new actions in Equora. Pause on chain stops every agent's key at the contract; revoking a grant stops that key for good.</p>
        </div>
        <div className="flex flex-wrap gap-3">
          {s.enabled
            ? <button className="btn btn-secondary" disabled={busy} onClick={() => act(async () => { await api(`${base}/agent/stop`, {}); return "Agent stopped. It takes no new actions."; })}>Stop agent</button>
            : <button className="btn btn-primary" disabled={busy || !v.policy} onClick={() => act(async () => { await api(`${base}/agent/start`, {}); return "Agent on. It runs on schedule."; })}>Start agent</button>}
          <button className="btn btn-secondary" disabled={busy || !s.enabled} onClick={() => act(async () => {
            const r = await api<{ outcome: string }>(`${base}/agent/run-now`, {});
            return `Ran once: ${OUTCOME[r.outcome] ?? pretty(r.outcome)}.`;
          })}>Run now</button>
          {s.paused !== null && <button className={`btn ${s.paused ? "btn-primary" : "btn-secondary"}`} disabled={busy} onClick={() => { setBusy(true); void setPaused(!s.paused).finally(() => { setBusy(false); void load(); }); }}>{s.paused ? "Resume on chain" : "Pause on chain"}</button>}
        </div>
      </div>

      {v.alerts.some((x) => !x.resolvedAt) && (
        <ul className="space-y-2" aria-label="Agent alerts">
          {v.alerts.filter((x) => !x.resolvedAt).map((x) => (
            <li key={x.id} className={`rounded-xl border-l-4 bg-surface px-4 py-3 text-sm ${x.severity === "danger" ? "border-danger" : x.severity === "warning" ? "border-caution" : "border-ink/30"}`}>
              <p className="font-semibold">{x.title}</p>
              <p className="text-muted">{x.detail}</p>
              <p className="mt-0.5 text-xs text-muted">Since {ago(x.firstAt)}{x.seen > 1 ? `, raised ${x.seen} times` : ""}; last checked {ago(x.lastAt)}.</p>
            </li>
          ))}
        </ul>
      )}

      {open.map((ap) => (
        <article key={ap.id} className="panel border-caution bg-surface p-5" aria-label={`Approval for ${ap.obligation}`}>
          <p className="text-sm font-semibold text-caution">Needs your approval</p>
          <h3 className="mt-1 text-xl font-black"><span className="num">{ap.missing}</span> USDC missing for {ap.obligation}</h3>
          <p className="mt-1 text-sm text-muted">Due by {time(ap.deadline)}. The agent reserved what free cash it could. {ap.note}</p>
          <ul className="mt-3 space-y-1 text-sm">
            {ap.options.map((o) => (
              <li key={o.id} className="flex flex-wrap gap-x-3">
                <span className="font-semibold">{o.id}{o.id === ap.recommended ? " (recommended)" : ""}</span>
                <span className="text-muted">{o.legs.join(", ")}</span>
                {Number(o.newDebt) > 0 && <span className="text-caution">new debt {o.newDebt} USDC</span>}
                {Number(o.leavesMissing) > 0 && <span className="text-danger">still {o.leavesMissing} short</span>}
              </li>
            ))}
          </ul>
          <div className="mt-4 flex flex-wrap gap-3">
            <a className="btn btn-primary" href={`#intent-${ap.intent}`}>Review and fund</a>
            <button className="btn btn-secondary" disabled={busy} onClick={() => act(async () => { await api(`${base}/agent/approvals/${ap.id}/reject`, {}); return "Declined. The intent stays open; the agent will ask again only if the gap changes."; })}>Decline</button>
          </div>
        </article>
      ))}

      <div className="grid gap-5 xl:grid-cols-2">
        <PolicyCard policy={v.policy} busy={busy} onSave={(p) => act(async () => {
          await signText("agent/policy-drafts", p, (d) => ["agent/policy-confirm", { draft: d.draft }]);
          return "Policy signed and active.";
        })} />
        <section className="panel bg-surface p-5" aria-labelledby="agent-authority">
          <h3 id="agent-authority" className="wide text-xl font-black">Authority on chain</h3>
          <p className="mt-1 text-xs text-muted">What each grant's key may do, read from Stellar. The agent can never borrow, sell, repay or withdraw.</p>
          <ul className="mt-3 divide-y divide-line text-sm">
            {v.authority.length === 0 && <li className="py-2 text-muted">No grants yet.</li>}
            {v.authority.map((a) => (
              <li key={a.grant} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
                <span className="font-semibold">{a.label}</span>
                <span className={a.status === "active" ? "text-muted" : "text-danger"}>
                  {a.status !== "active" ? a.status : a.legacy ? "pay and settle (older account)" : a.actions.join(", ")}
                  {a.status === "active" && a.windowLeft !== null && `; ${a.windowLeft} USDC left this window`}
                </span>
              </li>
            ))}
          </ul>
          {!capable.length && <p className="mt-3 text-xs font-semibold text-caution">Give the agent a grant with open, reserve and settle to let it handle bills.</p>}
        </section>
      </div>

      <section aria-labelledby="agent-bills">
        <h3 id="agent-bills" className="wide text-xl font-black">Bills</h3>
        <p className="mt-1 text-sm text-muted">Each payment becomes one intent, at most once, however often the agent runs.</p>
        <div className="mt-4 grid gap-5 xl:grid-cols-2">
          {v.obligations.filter((o) => o.status !== "draft").map((o) => (
            <article key={o.id} className={`panel bg-surface p-5 ${o.status === "active" ? "" : "opacity-70"}`}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h4 className="text-lg font-black">{o.label}</h4>
                  <p className="text-sm text-muted">{o.variable && "Up to "}<span className="num text-ink">{o.amount}</span> USDC to {known.find((k) => k.address === o.recipient)?.label ?? short(o.recipient)}, {o.intervalDays ? `every ${o.intervalDays} days, ${o.maxOccurrences} times` : "once"}</p>
                </div>
                <span className={`chip shrink-0 ${o.status === "active" ? "border-room text-room" : "border-line text-muted"}`}>{o.status === "active" ? "Active" : "Paused"}</span>
              </div>
              <ol className="mt-3 space-y-1 text-sm">
                {o.occurrences.map((x) => (
                  <li key={x.id} className="flex flex-wrap items-center gap-x-3">
                    <span className={`chip w-24 justify-center ${OCC_TONE[x.status] ?? "border-line text-muted"}`}>{OCC[x.status] ?? x.status}</span>
                    <span>{time(x.dueAt)}</span>
                    {x.reason && <span className="text-xs text-muted">{pretty(x.reason)}</span>}
                    {x.intent && <a className="text-xs font-semibold underline" href={`#intent-${x.intent}`}>Intent</a>}
                    {o.variable && x.amount && <span className="text-xs"><span className="num">{x.amount}</span> USDC, signed</span>}
                    {o.variable && o.status === "active" && !x.intent && ["scheduled", "blocked"].includes(x.status) && (
                      <BillAmount cap={o.amount} signed={x.amount} busy={busy}
                        onSign={(amount) => act(async () => {
                          const d = await api<{ message: string }>(`${base}/occurrences/${x.id}/amount-drafts`, { amount });
                          const signature = await signStellarMessage(d.message);
                          await api(`${base}/occurrences/${x.id}/amount-confirm`, { amount, signature });
                          return `${amount} USDC signed for ${o.label} on ${time(x.dueAt)}. The agent opens it when it is due.`;
                        })}
                        onSkip={() => act(async () => { await api(`${base}/occurrences/${x.id}/skip`, {}); return `${o.label} on ${time(x.dueAt)} skipped. Nothing is paid.`; })} />
                    )}
                  </li>
                ))}
              </ol>
              {o.status === "active" && <button className="btn btn-secondary mt-4 min-h-9 px-3 text-xs" disabled={busy} onClick={() => act(async () => { await api(`${base}/obligations/${o.id}/pause`, {}); return `${o.label} paused. Intents already open stay open.`; })}>Pause bill</button>}
            </article>
          ))}
          <NewBill busy={busy} grants={grants.filter((g) => capable.some((c) => c.grant === g.id))} onSave={(b) => act(async () => {
            await signText("obligations/drafts", b, (d) => [`obligations/${d.draft}/confirm`, {}]);
            return `${b.label} signed. The agent will open it as an intent before it is due.`;
          })} />
        </div>
      </section>

      {report && (
        <section className="panel bg-surface p-5" aria-labelledby="agent-report">
          <h3 id="agent-report" className="wide text-xl font-black">Today's report</h3>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div><dt className="text-muted">Balance</dt><dd className="num text-2xl">{report.actual.balance}</dd></div>
            <div><dt className="text-muted">Reserved</dt><dd className="num text-2xl">{report.actual.reserved}</dd></div>
            <div><dt className="text-muted">Free</dt><dd className="num text-2xl">{report.actual.free}</dd></div>
            <div><dt className="text-muted">Short for bills</dt><dd className={`num text-2xl ${Number(report.obligations.shortfall) > 0 ? "text-danger" : ""}`}>{report.obligations.shortfall}</dd></div>
          </dl>
          <p className="mt-3 text-sm text-muted">
            {report.obligations.upcoming} upcoming payment{report.obligations.upcoming === 1 ? "" : "s"}, {report.obligations.remainingDue} USDC still to cover.
            {Number(report.obligations.cashTargetTopUp) > 0 && ` ${report.obligations.cashTargetTopUp} USDC more would meet your cash target.`}
            {` Paid today: ${report.settled.length ? report.settled.map((x) => `${x.amount} USDC`).join(", ") : "nothing"}.`}
          </p>
          <p className="mt-2 text-xs text-muted">{report.note}</p>
        </section>
      )}

      <section aria-labelledby="agent-activity">
        <h3 id="agent-activity" className="wide text-xl font-black">Activity</h3>
        {v.runs.every((r) => !r.steps?.length) && <p className="mt-2 text-sm text-muted">No actions yet. Every run that does something is listed here with its transaction.</p>}
        <ul className="panel mt-3 divide-y divide-line overflow-hidden empty:hidden">
          {v.runs.flatMap((r) => (r.steps ?? []).map((st, i) => (
            <li key={`${r.id}-${i}`} className="flex flex-wrap items-baseline gap-x-4 gap-y-1 px-5 py-3 text-sm">
              <span className="w-28 text-xs text-muted">{ago(st.at)}</span>
              <span className={`w-20 font-semibold ${st.ok ? "" : "text-danger"}`}>{st.action}</span>
              <span className="min-w-0 flex-1">{st.detail}</span>
              {st.tx && <a className="text-xs font-semibold underline" href={explorer(st.tx)} target="_blank" rel="noreferrer">Transaction</a>}
            </li>
          )))}
        </ul>
      </section>
    </div>
  );
}

/** A variable bill's amount for one payment: typed, then signed as exact text in the owner's wallet. */
function BillAmount({ cap, signed, busy, onSign, onSkip }: { cap: string; signed: string | null; busy: boolean; onSign: (amount: string) => void; onSkip: () => void }) {
  const [open, setOpen] = useState(!signed);
  const [amount, setAmount] = useState(signed ?? "");
  if (!open) return <button className="text-xs font-semibold underline" disabled={busy} onClick={() => setOpen(true)}>Change</button>;
  return (
    <span className="flex basis-full flex-wrap items-center gap-2 pt-1">
      <label className="text-xs text-muted">{signed ? "New amount" : "Amount needed"}, up to {cap}
        <input className="field ml-2 inline-block h-8 w-24 py-0 text-sm" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
      </label>
      <button className="btn btn-primary min-h-8 px-3 text-xs" disabled={busy || !amount || Number(amount) <= 0 || Number(amount) > Number(cap)} onClick={() => onSign(amount)}>Sign amount</button>
      <button className="btn btn-secondary min-h-8 px-3 text-xs" disabled={busy} onClick={onSkip}>Skip this one</button>
    </span>
  );
}

function PolicyCard({ policy, busy, onSave }: { policy: Policy | null; busy: boolean; onSave: (p: object) => void }) {
  const [editing, setEditing] = useState(!policy);
  const [cashTarget, setCashTarget] = useState(policy?.cashTarget ?? "0");
  const [maxPayment, setMaxPayment] = useState(policy?.maxPayment ?? "5");
  const [maxNewDebt, setMaxNewDebt] = useState(policy?.maxNewDebt ?? "0");
  const [intervalSecs, setIntervalSecs] = useState(String(policy?.intervalSecs ?? 60));
  const [auto, setAuto] = useState({ autoOpen: policy?.autoOpen ?? true, autoReserve: policy?.autoReserve ?? true, autoSettle: policy?.autoSettle ?? true });
  useEffect(() => { if (policy) setEditing(false); }, [policy?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (policy && !editing) return (
    <section className="panel bg-surface p-5" aria-labelledby="agent-policy">
      <div className="flex items-start justify-between gap-3">
        <h3 id="agent-policy" className="wide text-xl font-black">Operating policy</h3>
        <span className="chip border-room text-room">Signed, rev {policy.revision}</span>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
        <dt className="text-muted">Largest payment</dt><dd className="num">{policy.maxPayment} USDC</dd>
        <dt className="text-muted">Free cash target</dt><dd className="num">{policy.cashTarget} USDC</dd>
        <dt className="text-muted">New debt it may propose</dt><dd className="num">{policy.maxNewDebt} USDC</dd>
        <dt className="text-muted">On its own it</dt><dd>{[policy.autoOpen && "opens", policy.autoReserve && "reserves", policy.autoSettle && "settles"].filter(Boolean).join(", ") || "only reports"}</dd>
        <dt className="text-muted">Runs every</dt><dd>{policy.intervalSecs / 60} min</dd>
      </dl>
      <button className="btn btn-secondary mt-4 min-h-9 px-3 text-xs" onClick={() => setEditing(true)}>Change policy</button>
    </section>
  );
  return (
    <section className="panel bg-surface p-5" aria-labelledby="agent-policy">
      <h3 id="agent-policy" className="wide text-xl font-black">{policy ? "New policy revision" : "Operating policy"}</h3>
      <p className="mt-1 text-xs text-muted">You sign this text in your Stellar wallet. It signs no transaction and moves no money.</p>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="text-sm text-muted">Largest payment<input className="field" inputMode="decimal" value={maxPayment} onChange={(e) => setMaxPayment(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Free cash target<input className="field" inputMode="decimal" value={cashTarget} onChange={(e) => setCashTarget(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">New debt it may propose<input className="field" inputMode="decimal" value={maxNewDebt} onChange={(e) => setMaxNewDebt(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Run every (seconds)<input className="field" inputMode="numeric" value={intervalSecs} onChange={(e) => setIntervalSecs(e.target.value.trim())} /></label>
      </div>
      <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm">
        {([["autoOpen", "Opens bills"], ["autoReserve", "Reserves free cash"], ["autoSettle", "Settles when funded"]] as const).map(([k, l]) => (
          <label key={k} className="flex items-center gap-2"><input type="checkbox" className="accent-ink" checked={auto[k]} onChange={() => setAuto((a) => ({ ...a, [k]: !a[k] }))} />{l}</label>
        ))}
      </div>
      <p className="mt-2 text-xs text-muted">A loan is only ever proposed. You approve it and sign it yourself. Pilot limit: 25 USDC of new debt.</p>
      <div className="mt-4 flex gap-3">
        <button className="btn btn-primary" disabled={busy || !maxPayment} onClick={() => onSave({ cashTarget, maxPayment, maxNewDebt, intervalSecs: Number(intervalSecs), ...auto })}>Sign policy</button>
        {policy && <button className="btn btn-secondary" onClick={() => setEditing(false)}>Cancel</button>}
      </div>
    </section>
  );
}

function NewBill({ busy, grants, onSave }: {
  busy: boolean; grants: GrantLite[];
  onSave: (b: { grant: string; recipient: string; amount: string; variable?: boolean; label: string; firstDueAt: string; intervalDays?: number; maxOccurrences?: number; leadMinutes: number }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [grant, setGrant] = useState(grants[0]?.id ?? "");
  const g = grants.find((x) => x.id === grant) ?? grants[0];
  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("");
  const [label, setLabel] = useState("Vendor invoice");
  const [due, setDue] = useState(soon);
  const [repeat, setRepeat] = useState("");
  const [times, setTimes] = useState("4");
  const [lead, setLead] = useState("60");
  const [variable, setVariable] = useState(false);
  const to = recipient || g?.onChain?.recipients[0]?.address || "";
  if (!grants.length) return (
    <p className="rounded-[1.5rem] border-2 border-dashed border-ink/30 p-6 text-sm text-muted">To add bills, give the agent a grant that may open, reserve and settle, on an account made with per-action grants.</p>
  );
  if (!open) return (
    <button className="flex min-h-48 flex-col items-center justify-center gap-2 rounded-[1.5rem] border-2 border-dashed border-ink/40 p-6 font-bold transition-colors hover:border-ink hover:bg-stellar" onClick={() => setOpen(true)}>
      <span aria-hidden="true" className="wide text-4xl font-black">+</span>Add a bill
    </button>
  );
  return (
    <article className="panel bg-surface p-5">
      <h4 className="text-lg font-black">New bill</h4>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="col-span-2 text-sm text-muted">Name<input className="field" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} /></label>
        <label className="text-sm text-muted">Paid under<select className="field" value={g?.id ?? ""} onChange={(e) => { setGrant(e.target.value); setRecipient(""); }}>{grants.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}</select></label>
        <label className="text-sm text-muted">To<select className="field" value={to} onChange={(e) => setRecipient(e.target.value)}>{g?.onChain?.recipients.map((r) => <option key={r.address} value={r.address}>{r.label ?? short(r.address)}</option>)}</select></label>
        <label className="col-span-2 flex items-center gap-2 text-sm"><input type="checkbox" className="accent-ink" checked={variable} onChange={() => setVariable((v) => !v)} />The amount changes each time</label>
        <label className="text-sm text-muted">{variable ? "Up to (USDC)" : "Amount (USDC)"}<input className="field" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Due<input className="field" type="datetime-local" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <label className="text-sm text-muted">Repeat every (days)<input className="field" inputMode="numeric" placeholder="once" value={repeat} onChange={(e) => setRepeat(e.target.value.trim())} /></label>
        {repeat ? <label className="text-sm text-muted">How many times<input className="field" inputMode="numeric" value={times} onChange={(e) => setTimes(e.target.value.trim())} /></label>
          : <label className="text-sm text-muted">Open it this early (min)<input className="field" inputMode="numeric" value={lead} onChange={(e) => setLead(e.target.value.trim())} /></label>}
      </div>
      <p className="mt-2 text-xs text-muted">{variable
        ? "You sign the bill and its cap now, then each payment's exact amount before it is due. Without that signature the agent pays nothing."
        : "You sign the exact bill text. The agent opens it on chain before the due time and settles it once it is fully funded."}</p>
      <div className="mt-4 flex gap-3">
        <button className="btn btn-primary" disabled={busy || !g || !to || !amount || !label || !due} onClick={() => onSave({
          grant: g!.id, recipient: to, amount, label, ...(variable ? { variable: true } : {}), firstDueAt: new Date(due).toISOString(), leadMinutes: Number(lead) || 0,
          ...(repeat ? { intervalDays: Number(repeat), maxOccurrences: Number(times) } : {}),
        })}>Sign bill</button>
        <button className="btn btn-secondary" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </article>
  );
}
