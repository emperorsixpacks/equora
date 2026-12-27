"use client";
import { useCallback, useEffect, useState } from "react";
import { api, short } from "../lib/api";
import { useSession } from "../lib/session";
import { sendStellar } from "../lib/wallets";
import { AgentChat } from "./agent-chat";
import { FundingProposal } from "./funding-proposal";
import { Intents } from "./intents";
import { XoxnoPanel } from "./xoxno-panel";
import { MonitorPanel } from "./monitor-panel";
import { AgentConsole } from "./agent-console";
import { Band, BandStats, Shell } from "./shell";

type Net = { env: "testnet" | "mainnet"; passphrase: string; rpc: string };
type Summary = { id: string; name: string; contract: string; balance: string | null; activeGrants: number | null; paused: boolean | null };
type Grant = {
  id: string; label: string; delegate: string; grantId: number | null; status: "pending" | "active" | "revoked"; createTx: string | null; revokeTx: string | null;
  onChain: null | {
    actions: GrantAction[]; flags: boolean;
    revision: number; maxPerPayment: string; periodCap: string; lifetimeCap: string | null; windowSpent: string; lifetimeSpent: string;
    periodDays: number; windowEndsAt: number; validUntil: number; expired: boolean; recipients: { address: string; label: string | null }[];
  };
};
type GrantAction = "pay" | "open" | "reserve" | "settle";
const ACTIONS: { id: GrantAction; label: string; help: string }[] = [
  { id: "pay", label: "Pay", help: "send a direct payment to a listed vendor" },
  { id: "open", label: "Open intents", help: "hold an exact obligation on chain" },
  { id: "reserve", label: "Reserve cash", help: "set free treasury cash aside for an intent" },
  { id: "settle", label: "Settle intents", help: "pay a fully funded intent, once" },
];
type OwnerAction = (path: string, body: object, done: string, confirm?: (draft: { grant?: string }) => string) => Promise<boolean>;
type Payment = { id: string; grant: string; by: string; recipient: string; recipientLabel: string | null; amount: string; memo: string | null; status: string; reason: string | null; txHash: string | null; at: string };
type Detail = {
  id: string; name: string; contract: string; env: string; walletUsdc: string; delegatePayments: boolean;
  chain: {
    balance: string; spendable: string; floor: string; paused: boolean; windowCap: string | null; windowSpent: string; windowEndsAt: number; periodDays: number; activeGrants: number;
    intents: boolean; reserved: string; free: string; windowCommitted: string; activeIntents: number; actionFlags: boolean;
  };
  grants: Grant[]; recipients: { label: string; address: string }[]; payments: Payment[];
};

/** Contract and service codes in words. Every refusal is shown, never hidden. */
const REASON: Record<string, string> = {
  PER_PAYMENT_LIMIT: "over this agent's per-payment cap",
  PERIOD_LIMIT: "over this agent's cap for the current window",
  LIFETIME_LIMIT: "over this agent's lifetime cap",
  ACCOUNT_PERIOD_LIMIT: "over the account's shared cap for this window",
  RECIPIENT_NOT_ALLOWED: "that vendor is not on this agent's list",
  PROTECTED_BALANCE: "it would dip into the protected balance",
  INSUFFICIENT_FUNDS: "the account does not hold enough USDC",
  OWNER_CANCELLED: "you declined it",
  GRANT_REVOKED: "this agent's access was revoked",
  GRANT_EXPIRED: "this agent's access expired",
  ACCOUNT_PAUSED: "the account is paused",
  DELEGATE_PAYMENTS_DISABLED: "agent payments are switched off on this server",
  MAINNET_WRITES_DISABLED: "mainnet payments are switched off for the pilot",
  RECIPIENT_TRUSTLINE_MISSING: "the vendor cannot receive USDC yet (no trustline)",
  STALE_SEQUENCE: "another payment went first; try again",
  STALE_POLICY: "the rules changed while this was prepared; try again",
};
const reason = (c: string | null) => (c ? REASON[c] ?? c.toLowerCase().replaceAll("_", " ") : "");
const STATUS: Record<string, string> = { needs_funds: "Needs funds", awaiting_owner: "Waiting for you", cancelled: "Cancelled", confirmed: "Paid", refused: "Refused", submitted: "Sending", signing: "Signing", unknown: "Checking", failed: "Failed", created: "Queued" };
const when = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const pct = (a: string, b: string | null) => (b && Number(b) > 0 ? Math.min(100, (Number(a) / Number(b)) * 100) : 0);

function Meter({ label, used, cap }: { label: string; used: string; cap: string | null }) {
  const p = pct(used, cap);
  return (
    <div>
      <div className="flex justify-between gap-3 text-sm"><span className="font-semibold">{label}</span><span className="num text-base">{used} of {cap ?? "no cap"} USDC</span></div>
      <div className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-ink/10 ring-1 ring-ink/20" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={Number(cap ?? 0)} aria-valuenow={Number(used)}>
        <div className={`h-full rounded-full transition-[width] duration-700 motion-reduce:transition-none ${p >= 90 ? "bg-danger" : "bg-ink"}`} style={{ width: `${p}%` }} />
      </div>
    </div>
  );
}

/** Section heading inside the console: a heavy rule and a wide title, like the rest of the site. */
function Section({ title, lede, children, id }: { title: string; lede?: React.ReactNode; children: React.ReactNode; id: string }) {
  return (
    <section aria-labelledby={id} className="mt-14 border-t-2 border-ink pt-6 first:mt-0">
      <h2 id={id} className="text-2xl sm:text-3xl">{title}</h2>
      {lede && <p className="mt-2 max-w-2xl text-muted">{lede}</p>}
      <div className="mt-6">{children}</div>
    </section>
  );
}

const CHIP: Record<string, string> = {
  confirmed: "border-room bg-room text-white",
  refused: "border-danger bg-danger text-white",
  failed: "border-danger bg-danger text-white",
  awaiting_owner: "border-caution bg-caution text-white",
  needs_funds: "border-caution text-caution",
};

export function Accounts() {
  const { session: user, openWallets, signStellarTx, stellarNet } = useSession();
  const [net, setNet] = useState<Net | null>(null);
  const [list, setList] = useState<Summary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; failed?: boolean } | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api<{ network: Net; delegatePayments: boolean; accounts: Summary[] }>("/api/credit-accounts");
      setNet(r.network); setList(r.accounts);
      setSelected((s) => s ?? r.accounts.at(-1)?.id ?? null);
    } catch (e) { setUnavailable((e as Error).message); }
  }, []);
  const loadDetail = useCallback(async (id: string) => setDetail(await api<Detail>(`/api/credit-accounts/${id}/overview`)), []);
  useEffect(() => { if (user) void load(); }, [user, load]);
  useEffect(() => { if (selected) loadDetail(selected).catch((e) => setStatus({ text: e.message, failed: true })); }, [selected, loadDetail]);

  const wrongNet = !!net && !!stellarNet && stellarNet !== net.passphrase;
  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true); setStatus(null);
    try { const done = await fn(); if (done) setStatus({ text: done }); return true; }
    catch (e) { setStatus({ text: (e as Error).message.split("\n")[0]!, failed: true }); return false; }
    finally { setBusy(false); await load(); if (selected) await loadDetail(selected).catch(() => {}); }
  };
  /** The owner's wallet signs every owner action. Returns the confirmed hash. */
  const sign = async (xdr: string) => {
    if (!net) throw new Error("Loading network.");
    if (wrongNet) throw new Error(`Switch your Stellar wallet to ${net.env} first.`);
    let hash = "";
    await sendStellar(xdr, signStellarTx, { passphrase: net.passphrase, stellarRpcUrl: net.rpc }, async (h) => { hash = h; setStatus({ text: `Submitted ${short(h)}. Waiting for Stellar…` }); });
    return hash;
  };
  const base = selected ? `/api/credit-accounts/${selected}` : "";
  /** Draft, sign in the owner's wallet, then (optionally) have the server confirm it against chain. */
  const ownerAction: OwnerAction = (path, body, done, confirm) => run(async () => {
    const draft = await api<{ xdr: string; grant?: string }>(`${base}/${path}`, body);
    const hash = await sign(draft.xdr);
    if (confirm) await api(`${base}/${confirm(draft)}`, { hash });
    return done;
  });
  const explorer = (kind: "tx" | "contract", id: string) => `https://stellar.expert/explorer/${net?.env === "mainnet" ? "public" : "testnet"}/${kind}/${id}`;

  const refreshAll = () => { void load(); if (selected) void loadDetail(selected).catch(() => {}); };
  const testUsdc = () => run(async () => { await sign((await api<{ xdr: string }>("/api/credit-accounts", { action: "test-usdc", amount: "5" })).xdr); return "Bought 5 test USDC."; });
  const d = detail;

  const band = (
    <Band tone="stellar"
      title={d ? d.name : list && list.length === 0 ? "Open your first account" : "Accounts your agents can spend from"}
      kicker={<>
        {net && <span className={`chip ${net.env === "testnet" ? "border-ink bg-ink text-white" : "border-ink"}`}>{net.env === "testnet" ? "Stellar testnet: test USDC only" : "Stellar mainnet"}</span>}
        {d && <a className="chip border-ink font-mono text-xs hover:bg-ink hover:text-white" href={explorer("contract", d.contract)} target="_blank" rel="noreferrer">Contract {short(d.contract)}</a>}
      </>}
      lede={d ? undefined : "Fund a USDC account you own, then give each agent a grant: named vendors, a cap per payment, a cap per window, an end date. The contract enforces every rule. Revoke any time; withdraw any time."}>
      {!user && <button type="button" className="btn btn-primary min-h-12 px-7" onClick={openWallets}>Sign in with your wallets</button>}
      {list && list.length > 1 && (
        <div className="mb-8 flex flex-wrap gap-2" role="tablist" aria-label="Accounts">
          {list.map((a) => (
            <button key={a.id} role="tab" aria-selected={a.id === selected} onClick={() => setSelected(a.id)}
              className={`rounded-lg border-[1.5px] border-ink px-4 py-1.5 text-sm font-bold ${a.id === selected ? "bg-ink text-white" : "hover:bg-ink/10"}`}>{a.name}</button>
          ))}
        </div>
      )}
      {d && <Console d={d} busy={busy} ownerAction={ownerAction} testUsdc={testUsdc} />}
      {user && !list && !unavailable && <div className="skeleton h-28 rounded-2xl" aria-label="Reading your accounts" />}
    </Band>
  );

  return (
    <Shell band={band}>
      {wrongNet && <p className="mb-8 rounded-2xl border-[1.5px] border-caution bg-caution/10 p-4 text-sm font-semibold">Your Stellar wallet is on another network. Switch it to {net!.env} to sign.</p>}
      {status && <p aria-live="polite" className={`mb-8 rounded-2xl border-[1.5px] p-4 text-sm break-all ${status.failed ? "border-danger bg-danger/5 text-danger" : "border-ink bg-ground"}`}>{status.text}</p>}
      {unavailable && <p className="text-danger">{unavailable}</p>}
      {user && list && !unavailable && (
        <div className="grid gap-12 lg:grid-cols-[minmax(0,1fr)_25rem]">
          <div>
            {list.length === 0 && <CreateAccount busy={busy} run={run} sign={sign} onCreated={(id) => setSelected(id)} testnet={net?.env === "testnet"} />}
            {d && (
              <AccountView d={d} busy={busy} explorer={explorer} ownerAction={ownerAction} run={run} sign={sign} refresh={refreshAll}
                pay={(body) => run(async () => {
                  const p = await api<Payment>(`${base}/payments`, { ...body, idempotencyKey: crypto.randomUUID() });
                  return p.status === "confirmed" ? `Paid ${p.amount} USDC with the agent's key. No owner signature needed.` : p.status === "needs_funds" ? "Every rule passes, but the account is short of cash. Review the funding options in Receipts." : p.status === "refused" ? `Refused: ${reason(p.reason)}.` : `Payment ${STATUS[p.status] ?? p.status}.`;
                })} />
            )}
            <MonitorPanel sign={sign} explorer={(h) => explorer("tx", h)} onChange={refreshAll} />
            <XoxnoPanel sign={sign} explorer={(h) => explorer("tx", h)} />
          </div>
          <aside className="lg:sticky lg:top-24 lg:max-h-[calc(100vh-7rem)] lg:self-start lg:overflow-y-auto [&>section]:mt-0" aria-label="Assistant">
            <AgentChat sign={sign} explorer={(h) => explorer("tx", h)} onChange={refreshAll} />
          </aside>
        </div>
      )}
    </Shell>
  );
}

/** The figures and owner controls that sit in the yellow band: what is there, what agents can use, and the switches. */
function Console({ d, busy, ownerAction, testUsdc }: { d: Detail; busy: boolean; ownerAction: OwnerAction; testUsdc: () => Promise<unknown> }) {
  const [move, setMove] = useState("");
  const c = d.chain;
  return (
    <>
      <BandStats items={[
        { label: "Balance", value: <>{c.balance}<span className="ml-1.5 text-xl">USDC</span></>, sub: `Your wallet holds ${d.walletUsdc} USDC` },
        c.intents
          ? { label: "Reserved for intents", value: c.reserved, sub: `${c.free} free; ${c.activeIntents} open intent${c.activeIntents === 1 ? "" : "s"}` }
          : { label: "Agents can spend", value: c.paused ? "0" : c.spendable, sub: `${c.floor} USDC protected` },
        { label: "Spent this window", value: c.windowSpent, sub: `${Number(c.windowCommitted) > 0 ? `+${c.windowCommitted} committed to intents, ` : ""}of ${c.windowCap ?? "no cap"}, resets ${when(c.windowEndsAt)}` },
        { label: "Status", value: <span className={c.paused ? "text-danger" : ""}>{c.paused ? "Paused" : "Live"}</span>, sub: `${c.activeGrants} active grant${c.activeGrants === 1 ? "" : "s"}${c.intents ? `; agents can spend ${c.paused ? "0" : c.spendable}, ${c.floor} protected` : ""}` },
      ]} />
      <div className="mt-8"><Meter label="All agents together, this window" used={c.windowSpent} cap={c.windowCap} /></div>
      <div className="mt-8 flex flex-wrap items-end gap-3">
        <label className="text-sm font-semibold">Amount (USDC)<input className="field w-40 bg-surface" inputMode="decimal" placeholder="0.00" value={move} onChange={(e) => setMove(e.target.value.trim())} /></label>
        <button className="btn btn-primary" disabled={busy || !move} onClick={() => ownerAction("deposit-drafts", { amount: move }, `Deposited ${move} USDC.`)}>Deposit</button>
        <button className="btn btn-secondary" disabled={busy || !move} onClick={() => ownerAction("withdraw-drafts", { amount: move }, `Withdrew ${move} USDC to your wallet.`)}>Withdraw</button>
        <button className={`btn ${c.paused ? "btn-primary" : "btn-secondary"} sm:ml-auto`} disabled={busy} onClick={() => ownerAction("policy-drafts", { paused: !c.paused }, c.paused ? "Agents can spend again." : "Paused. No agent can pay until you resume.")}>{c.paused ? "Resume agents" : "Pause all agents"}</button>
        {d.env === "testnet" && <button className="btn min-h-10 text-sm underline" disabled={busy} onClick={testUsdc}>Get 5 test USDC</button>}
      </div>
    </>
  );
}

function CreateAccount({ busy, run, sign, onCreated, testnet }: {
  busy: boolean; testnet: boolean; run: (fn: () => Promise<string | void>) => Promise<boolean>; sign: (xdr: string) => Promise<string>; onCreated: (id: string) => void;
}) {
  const [name, setName] = useState("Agent spending");
  const [windowCap, setWindowCap] = useState("25");
  const [floor, setFloor] = useState("1");
  return (
    <section className="panel p-6 sm:p-8">
      <h2 className="text-2xl">Open a credit account</h2>
      <p className="mt-1 text-sm text-muted">A contract only your wallet controls. The account cap limits all agents together; the protected balance is never spendable by them.</p>
      <div className="mt-4 grid gap-4 sm:grid-cols-3">
        <label className="text-sm text-muted">Name<input className="field" value={name} onChange={(e) => setName(e.target.value)} maxLength={40} /></label>
        <label className="text-sm text-muted">All agents, per 30 days (USDC)<input className="field" inputMode="decimal" value={windowCap} onChange={(e) => setWindowCap(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Protected balance (USDC)<input className="field" inputMode="decimal" value={floor} onChange={(e) => setFloor(e.target.value.trim())} /></label>
      </div>
      <div className="mt-5 flex flex-wrap items-center gap-4">
        <button className="btn btn-primary" disabled={busy || !name} onClick={() => run(async () => {
          const { xdr } = await api<{ xdr: string }>("/api/credit-accounts", { action: "draft", windowCap: windowCap || null, floor: floor || "0", periodDays: 30 });
          const hash = await sign(xdr);
          const a = await api<{ id: string }>("/api/credit-accounts", { action: "confirm", hash, name });
          onCreated(a.id);
          return "Account created and verified on chain.";
        })}>Create account</button>
        {testnet && <button className="text-sm font-semibold text-action underline" disabled={busy} onClick={() => run(async () => {
          await sign((await api<{ xdr: string }>("/api/credit-accounts", { action: "test-usdc", amount: "5" })).xdr); return "Bought 5 test USDC with test XLM.";
        })}>Get 5 test USDC</button>}
      </div>
    </section>
  );
}

function AccountView({ d, busy, explorer, ownerAction, pay, run, sign, refresh }: {
  d: Detail; busy: boolean; explorer: (k: "tx" | "contract", id: string) => string;
  sign: (xdr: string) => Promise<string>; refresh: () => void;
  ownerAction: OwnerAction;
  run: (fn: () => Promise<string | void>) => Promise<boolean>;
  pay: (body: { grant: string; recipient: string; amount: string; memo?: string }) => Promise<boolean>;
}) {
  const [funding, setFunding] = useState<string | null>(null);
  const decide = (id: string, action: "execute" | "cancel") => run(async () => {
    const r = await api<Payment>(`/api/credit-accounts/${d.id}/payments/${id}/${action}`, {});
    return r.status === "confirmed" ? `Paid ${r.amount} USDC with the agent's key.` : `Payment ${STATUS[r.status] ?? r.status}${r.reason ? `: ${reason(r.reason)}` : ""}.`;
  });
  const active = d.grants.filter((g) => g.status === "active");
  return (
    <>
      <Section id="grants" title="Agents and grants" lede="Each agent gets its own key and its own rules. The contract checks every payment against them.">
        {!d.delegatePayments && <p className="mb-4 text-sm font-semibold text-caution">Agent payments are switched off on this server. Requests are checked and recorded, then refused.</p>}
        <div className="grid gap-5 xl:grid-cols-2">
          {d.grants.map((g) => <GrantCard key={g.id} g={g} busy={busy} explorer={explorer} ownerAction={ownerAction} pay={pay} />)}
          <NewGrant busy={busy} known={d.recipients} ownerAction={ownerAction} flags={d.chain.actionFlags} />
        </div>
      </Section>

      <Section id="intents" title="Liquidity intents" lede="Exact obligations held on Stellar: one payee, one amount, one deadline. Cash is reserved until the intent is funded, then it settles once, in full, under its grant.">
        <Intents accountId={d.id} grants={d.grants} known={d.recipients} enabled={d.chain.intents} sign={sign} explorer={(h) => explorer("tx", h)} onChange={refresh} />
      </Section>

      <Section id="agent" title="Treasury agent" lede="Give it a policy and a list of bills. On schedule it opens each bill as an intent, sets free cash aside, and settles once funded. When cash is short it asks you, with an exact plan. It never borrows.">
        <AgentConsole accountId={d.id} grants={d.grants} known={d.recipients} explorer={(h) => explorer("tx", h)} onChange={refresh}
          setPaused={(paused) => ownerAction("policy-drafts", { paused }, paused ? "Paused on chain. No agent key can act until you resume." : "Resumed. Agents can act again within their grants.")} />
      </Section>

      <Section id="receipts" title="Receipts" lede="Every payment request, paid or refused, with the reason and the Stellar transaction.">
        {d.payments.length === 0 && <p className="text-muted">No payment requests yet. {active.length ? "Try one from a grant above, or ask the assistant." : "Give an agent a grant first."}</p>}
        <ul className="panel divide-y divide-line overflow-hidden empty:hidden">
          {d.payments.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-4 text-sm">
              <span className={`chip w-24 justify-center ${CHIP[p.status] ?? "border-line text-muted"}`}>{STATUS[p.status] ?? p.status}</span>
              <span className="min-w-0 flex-1">
                <span className="num text-lg">{p.amount}</span> <span className="text-muted">USDC to</span> <span className="font-semibold">{p.recipientLabel ?? short(p.recipient)}</span>
                {p.memo && <span className="text-muted">, {p.memo}</span>}
                {p.reason && <span className={`block text-xs ${p.status === "refused" || p.status === "failed" ? "text-danger" : "text-muted"}`}>{reason(p.reason).replace(/^./, (x) => x.toUpperCase())}</span>}
              </span>
              <span className="flex items-center gap-3 text-xs text-muted">
                {d.grants.find((g) => g.id === p.grant)?.label}
                {p.txHash && <a className="font-semibold text-ink underline" href={explorer("tx", p.txHash)} target="_blank" rel="noreferrer">Transaction</a>}
                {p.status === "needs_funds" && <button className="btn btn-secondary min-h-9 px-3 text-xs" onClick={() => setFunding(funding === p.id ? null : p.id)}>{funding === p.id ? "Hide" : "Fund it"}</button>}
                {p.status === "awaiting_owner" && <>
                  <button className="btn btn-primary min-h-9 px-3 text-xs" disabled={busy} onClick={() => decide(p.id, "execute")}>Approve</button>
                  <button className="btn btn-secondary min-h-9 px-3 text-xs" disabled={busy} onClick={() => decide(p.id, "cancel")}>Decline</button>
                </>}
              </span>
              {funding === p.id && <div className="w-full"><FundingProposal accountId={d.id} paymentId={p.id} sign={sign} onDone={refresh} explorer={(h) => explorer("tx", h)} /></div>}
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

function GrantCard({ g, busy, explorer, ownerAction, pay }: {
  g: Grant; busy: boolean; explorer: (k: "tx" | "contract", id: string) => string;
  ownerAction: OwnerAction;
  pay: (body: { grant: string; recipient: string; amount: string; memo?: string }) => Promise<unknown>;
}) {
  const o = g.onChain;
  const [to, setTo] = useState(o?.recipients[0]?.address ?? "");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const live = g.status === "active" && o && !o.expired;
  return (
    <article className={`panel flex flex-col overflow-hidden bg-surface ${live ? "" : "opacity-70"}`}>
      <div className="flex items-start justify-between gap-3 border-b-[1.5px] border-ink p-5">
        <div className="min-w-0">
          <h3 className="wide truncate text-xl font-black">{g.label}</h3>
          <p className="mt-0.5 font-mono text-xs text-muted">Agent key {short(g.delegate)}{g.grantId ? `, grant ${g.grantId}` : ""}</p>
        </div>
        <span className={`chip shrink-0 ${live ? "border-room text-room" : "border-line text-muted"}`}>{g.status === "revoked" ? "Revoked" : o?.expired ? "Expired" : g.status === "pending" ? "Pending" : "Active"}</span>
      </div>
      {o && (
        <>
          <dl className="grid grid-cols-3 gap-3 border-b-[1.5px] border-ink p-5 text-sm">
            <div><dt className="text-muted">Per payment</dt><dd className="num text-2xl">{o.maxPerPayment}</dd></div>
            <div><dt className="text-muted">Per {o.periodDays} days</dt><dd className="num text-2xl">{o.periodCap}</dd></div>
            <div><dt className="text-muted">Ends</dt><dd className="num text-2xl">{when(o.validUntil)}</dd></div>
          </dl>
          <div className="space-y-3 border-b-[1.5px] border-ink p-5">
            <Meter label={`This window, resets ${when(o.windowEndsAt)}`} used={o.windowSpent} cap={o.periodCap} />
            {o.lifetimeCap && <Meter label="Lifetime" used={o.lifetimeSpent} cap={o.lifetimeCap} />}
            <p className="text-xs text-muted">Pays only: {o.recipients.map((r) => r.label ?? short(r.address)).join(", ")}</p>
            <p className="text-xs text-muted">May: {o.flags ? ACTIONS.filter((x) => o.actions.includes(x.id)).map((x) => x.label.toLowerCase()).join(", ") : "pay and settle (account made before per-action grants)"}</p>
          </div>
        </>
      )}
      {live && (
        <div className="p-5">
          <p className="text-sm font-semibold">Pay as this agent</p>
          <div className="mt-2 grid grid-cols-[1fr_6rem] gap-2">
            <select className="field" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Vendor">
              {o!.recipients.map((r) => <option key={r.address} value={r.address}>{r.label ?? short(r.address)}</option>)}
            </select>
            <input className="field" inputMode="decimal" placeholder="0.00" aria-label="Amount in USDC" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
          </div>
          <input className="field mt-2" placeholder="What for (optional)" maxLength={40} value={memo} onChange={(e) => setMemo(e.target.value)} />
          <div className="mt-3 flex flex-wrap gap-3">
            <button className="btn btn-primary" disabled={busy || !amount || !to} onClick={() => pay({ grant: g.id, recipient: to, amount, memo: memo || undefined })}>Request payment</button>
            <button className="btn btn-secondary" disabled={busy} onClick={() => ownerAction(`grants/${g.id}/revoke-drafts`, {}, `${g.label} can no longer pay. Revoked on chain.`, () => `grants/${g.id}/revoke-confirm`)}>Revoke</button>
          </div>
        </div>
      )}
      {(g.createTx || g.revokeTx) && (
        <div className="mt-auto flex gap-4 border-t border-line px-5 py-3 text-xs">
          {g.createTx && <a className="font-semibold underline" href={explorer("tx", g.createTx)} target="_blank" rel="noreferrer">Grant transaction</a>}
          {g.revokeTx && <a className="font-semibold underline" href={explorer("tx", g.revokeTx)} target="_blank" rel="noreferrer">Revoke transaction</a>}
        </div>
      )}
    </article>
  );
}

function NewGrant({ busy, known, ownerAction, flags }: { busy: boolean; known: { label: string; address: string }[]; ownerAction: OwnerAction; flags: boolean }) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("Research agent");
  const [per, setPer] = useState("1");
  const [cap, setCap] = useState("5");
  const [lifetime, setLifetime] = useState("");
  const [validDays, setValidDays] = useState("30");
  const [vendors, setVendors] = useState<{ label: string; address: string }[]>(known.length ? [known[0]!] : [{ label: "", address: "" }]);
  const [actions, setActions] = useState<GrantAction[]>(["pay", "settle"]);
  const toggle = (a: GrantAction) => setActions((xs) => (xs.includes(a) ? xs.filter((x) => x !== a) : [...xs, a]));
  const needsSettle = (actions.includes("open") || actions.includes("reserve")) && !actions.includes("settle");
  const edit = (i: number, k: "label" | "address", v: string) => setVendors((vs) => vs.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
  if (!open) return (
    <button className="flex min-h-64 flex-col items-center justify-center gap-2 rounded-[1.5rem] border-2 border-dashed border-ink/40 p-6 font-bold transition-colors hover:border-ink hover:bg-stellar" onClick={() => setOpen(true)}>
      <span aria-hidden="true" className="wide text-4xl font-black">+</span>Give an agent a grant
    </button>
  );
  return (
    <article className="panel bg-surface p-5">
      <h3 className="wide text-xl font-black">New grant</h3>
      <p className="mt-1 text-xs text-muted">Equora makes a fresh key for this agent. It can pay only these vendors, only within these caps, until you revoke it.</p>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="col-span-2 text-sm text-muted">Agent name<input className="field" maxLength={40} value={label} onChange={(e) => setLabel(e.target.value)} /></label>
        <label className="text-sm text-muted">Per payment<input className="field" inputMode="decimal" value={per} onChange={(e) => setPer(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Per 30 days<input className="field" inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Lifetime (optional)<input className="field" inputMode="decimal" placeholder="no cap" value={lifetime} onChange={(e) => setLifetime(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Valid for (days)<input className="field" inputMode="numeric" value={validDays} onChange={(e) => setValidDays(e.target.value.trim())} /></label>
      </div>
      <fieldset className="mt-3">
        <legend className="text-sm text-muted">Vendors it may pay (Stellar addresses with a USDC trustline)</legend>
        {vendors.map((v, i) => (
          <div key={i} className="mt-2 grid grid-cols-[6rem_1fr_auto] gap-2">
            <input className="field" placeholder="Name" aria-label="Vendor name" maxLength={40} value={v.label} onChange={(e) => edit(i, "label", e.target.value)} />
            <input className="field font-mono text-xs" placeholder="G…" aria-label="Vendor address" value={v.address} onChange={(e) => edit(i, "address", e.target.value.trim())} />
            <button type="button" className="text-sm text-muted" aria-label="Remove vendor" disabled={vendors.length === 1} onClick={() => setVendors((vs) => vs.filter((_, j) => j !== i))}>×</button>
          </div>
        ))}
        {vendors.length < 10 && <button type="button" className="mt-2 text-sm font-semibold text-action underline" onClick={() => setVendors((vs) => [...vs, { label: "", address: "" }])}>Add vendor</button>}
      </fieldset>
      {!flags && <p className="mt-4 text-xs text-muted">This account was made before per-action grants, so its agents may pay and settle. Open a new account to give the treasury agent its own rights.</p>}
      {flags && <fieldset className="mt-4">
        <legend className="text-sm text-muted">What this agent may do (the contract checks each one)</legend>
        <div className="mt-1 grid gap-1 sm:grid-cols-2">
          {ACTIONS.map((x) => (
            <label key={x.id} className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-1 accent-ink" checked={actions.includes(x.id)} onChange={() => toggle(x.id)} />
              <span><span className="font-semibold">{x.label}</span> <span className="text-muted">{x.help}</span></span>
            </label>
          ))}
        </div>
        <p className="mt-1 text-xs text-muted">For the treasury agent, tick open, reserve and settle. It still cannot borrow, sell or move funds out.</p>
        {needsSettle && <p className="mt-1 text-xs font-semibold text-danger">An agent that opens or reserves must also be allowed to settle.</p>}
      </fieldset>}
      <div className="mt-4 flex gap-3">
        <button className="btn btn-primary" disabled={busy || !label || !per || !cap || (flags && (!actions.length || needsSettle)) || vendors.some((v) => !v.address)} onClick={() => ownerAction("grants/drafts", {
          label, maxPerPayment: per, periodCap: cap, lifetimeCap: lifetime || null, periodDays: 30, validDays: Number(validDays),
          recipients: vendors.map((v) => ({ address: v.address, label: v.label || null })), ...(flags ? { actions } : {}),
        }, `${label} can now pay within its limits.`, (draft) => `grants/${draft.grant}/confirm`).then((ok) => ok && setOpen(false))}>Sign grant</button>
        <button className="btn btn-secondary" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </article>
  );
}
