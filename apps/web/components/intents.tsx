"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api, short } from "../lib/api";
import { useSession } from "../lib/session";
import { newEventAccount, signAndSendSolana } from "../lib/solana";
import { send, type PreparedCall } from "../lib/wallets";
import { borrowOnXoxno } from "./xoxno-panel";

type Receipt = { kind: string; txHash: string; amount: string | null; by: string; at: string };
type Leg = { kind: "reserve_cash" | "deposit" | "borrow" | "bridge"; usdc: string; amount: string; source?: string; routeId?: string; label?: string; network?: string; gross?: string | null; borrowApy?: number | null; fees?: string; risks?: string[] };
/** A CCTP transfer of the owner's own USDC, sent for one approved plan. */
type Bridge = { transfer: string; plan: string; direction: "to_stellar" | "sol_to_stellar"; state: string; burnTx: string; mintTx: string | null; error: string | null; arrived: string | null; createdAt: string };
type Option = { id: string; label: string; legs: Leg[]; usdcUncovered: string; usdcNewDebt: string; fees: string; interest30d: string | null; executable: boolean };
export type Plan = {
  id: string; revision: number; hash: string; status: string; chosen: string | null; expiresAt: string; remaining: string; recommended: string | null;
  options: Option[]; excluded: { routeId: string; label: string; reasons: string[] }[]; note: string;
};
export type Intent = {
  id: string; status: string; reason: string | null; by: string; recipient: string; amount: string; purpose: string | null; grant: string | null;
  expiresAt: number; intentId: string | null; openTx: string | null; settleTx: string | null; closeTx: string | null;
  chain: null | { state: string; phase: string; reserved: string; remaining: string; blocker: string; grantId: number | null; ledgerTime: number };
  receipts: Receipt[]; plan: Plan | null; bridges?: Bridge[];
};
type GrantLite = { id: string; label: string; status: string; onChain: null | { maxPerPayment: string; expired: boolean; recipients: { address: string; label: string | null }[] } };

const PHASE: Record<string, { label: string; tone: string }> = {
  DRAFT: { label: "Draft", tone: "border-line text-muted" },
  OPEN: { label: "Open", tone: "border-ink" },
  PARTIALLY_FUNDED: { label: "Partly funded", tone: "border-caution bg-caution text-white" },
  FUNDED: { label: "Funded", tone: "border-ink bg-stellar" },
  SETTLED: { label: "Settled", tone: "border-room bg-room text-white" },
  EXPIRED: { label: "Expired", tone: "border-danger text-danger" },
  CANCELED: { label: "Cancelled", tone: "border-line text-muted" },
  RELEASED: { label: "Released", tone: "border-line text-muted" },
  ABANDONED: { label: "Not opened", tone: "border-line text-muted" },
};
const BLOCKER: Record<string, string> = {
  NOT_FULLY_FUNDED: "Waiting for the rest of the cash.", INTENT_EXPIRED: "Past its deadline. Release it to free the cash.",
  GRANT_REVOKED: "The grant was revoked. It can never settle; release it.", STALE_POLICY: "The grant or account rules changed since it opened. Release it and open a new one.",
  GRANT_EXPIRED: "The grant expired. Release it.", ACCOUNT_PAUSED: "Agents are paused. Resume them, or cancel.", PROTECTED_BALANCE: "Settling would breach the protected balance. Add free cash or cancel.",
  INSUFFICIENT_FUNDS: "The account holds less than its reservations. Deposit more or cancel.",
};
const RELEASABLE = new Set(["INTENT_EXPIRED", "GRANT_REVOKED", "STALE_POLICY", "GRANT_EXPIRED"]);
const KIND: Record<string, string> = { open: "Opened", reserve: "Reserved", deposit: "Deposited", settle: "Settled", cancel: "Cancelled", release: "Released", bridge: "Bridged to your wallet" };
/** Transfer states the bridge worker reports, in the owner's words. */
const BRIDGE_STATE: Record<string, string> = {
  BURN_PENDING: "Sent. Waiting for the source chain to confirm.",
  ATTESTATION_PENDING: "In transit. Circle attests once the source chain is final; this can take a while. Do not send again.",
  ATTESTED: "Attested by Circle. Receive it in your Stellar wallet.",
  MINT_PENDING: "Receiving on Stellar.",
  COMPLETE: "Arrived in your Stellar wallet.",
  BURN_FAILED: "The send failed; nothing left your wallet.",
  BLOCKED: "Stopped: this transaction does not match your wallets.",
};
const BRIDGE_DONE = new Set(["COMPLETE", "BURN_FAILED", "BLOCKED"]);
const BORROW_PAGE: Record<string, string> = { "base-morpho": "/dashboard", "solana-kamino": "/solana" };
const deadline = (s: number) => new Date(s * 1000).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const phaseOf = (i: Intent) => i.chain?.phase ?? i.status.toUpperCase();

/**
 * Liquidity intents for one account: exact obligations the contract holds cash for and settles once.
 * Every step here is either signed in the owner's wallet or, for settlement under a grant, by that
 * grant's own key. Each confirmation is read back from Stellar before it shows.
 */
export function Intents({ accountId, grants, known, enabled, sign, explorer, onChange }: {
  accountId: string; grants: GrantLite[]; known: { label: string; address: string }[]; enabled: boolean;
  sign: (xdr: string) => Promise<string>; explorer: (hash: string) => string; onChange: () => void;
}) {
  const base = `/api/credit-accounts/${accountId}`;
  const [list, setList] = useState<Intent[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; failed?: boolean; tx?: string } | null>(null);
  const load = useCallback(async () => setList((await api<{ intents: Intent[] }>(`${base}/intents`)).intents), [base]);
  useEffect(() => { if (enabled) load().catch((e) => setMsg({ text: e.message, failed: true })); }, [enabled, load]);
  // While USDC is crossing the bridge, follow it without a reload.
  const inFlight = (list ?? []).some((i) => i.bridges?.some((b) => !BRIDGE_DONE.has(b.state)));
  useEffect(() => { if (!inFlight) return; const t = setInterval(() => void load().catch(() => {}), 8000); return () => clearInterval(t); }, [inFlight, load]);

  const act = async (fn: () => Promise<string | { text: string; tx?: string } | void>) => {
    setBusy(true); setMsg(null);
    try { const r = await fn(); if (r) setMsg(typeof r === "string" ? { text: r } : r); return true; }
    catch (e) { setMsg({ text: (e as Error).message.split("\n")[0]!, failed: true }); return false; }
    finally { setBusy(false); await load().catch(() => {}); onChange(); }
  };
  /** Sign an owner step, then have the server read it back from chain. */
  const step = async (i: string, path: string, body: object = {}, plan?: string) => {
    const d = await api<{ xdr: string | null; amount?: string }>(`${base}/intents/${i}/${path}`, body);
    if (!d.xdr) return { hash: null, amount: d.amount };
    const hash = await sign(d.xdr);
    await api(`${base}/intents/${i}/receipts`, { hash, plan });
    return { hash, amount: d.amount };
  };

  if (!enabled) return <p className="text-muted">This account was opened before liquidity intents. Open a new account to hold intents; this one still pays through grants.</p>;
  const live = (list ?? []).filter((i) => !["settled", "canceled", "released", "abandoned"].includes(i.status));
  const past = (list ?? []).filter((i) => !live.includes(i));
  return (
    <div>
      {msg && <p aria-live="polite" className={`mb-5 rounded-2xl border-[1.5px] p-4 text-sm break-all ${msg.failed ? "border-danger bg-danger/5 text-danger" : "border-ink bg-ground"}`}>
        {msg.text}{msg.tx && <a className="ml-2 font-semibold underline" href={explorer(msg.tx)} target="_blank" rel="noreferrer">Transaction</a>}
      </p>}
      <div className="grid gap-5 xl:grid-cols-2">
        {list === null && <div className="skeleton h-56 rounded-[1.5rem]" aria-label="Reading intents" />}
        {live.map((i) => <IntentCard key={i.id} i={i} grants={grants} known={known} busy={busy} act={act} step={step} base={base} sign={sign} explorer={explorer} />)}
        <NewIntent grants={grants} known={known} busy={busy} onCreate={(body) => act(async () => {
          const d = await api<{ intent: Intent; xdr: string | null }>(`${base}/intents/drafts`, { ...body, idempotencyKey: crypto.randomUUID() });
          if (!d.xdr) return "Draft recorded.";
          const hash = await sign(d.xdr);
          await api(`${base}/intents/${d.intent.id}/receipts`, { hash });
          return { text: `Opened on Stellar: ${d.intent.amount} USDC is now an obligation, with its full amount committed against the budget. Fund it next.`, tx: hash };
        })} />
      </div>
      {past.length > 0 && (
        <ul className="panel mt-6 divide-y divide-line overflow-hidden">
          {past.map((i) => {
            const ph = PHASE[phaseOf(i)] ?? PHASE.OPEN!;
            const tx = i.settleTx ?? i.closeTx;
            return (
              <li key={i.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3 text-sm">
                <span className={`chip w-28 justify-center ${ph.tone}`}>{ph.label}</span>
                <span className="min-w-0 flex-1"><span className="num text-lg">{i.amount}</span> <span className="text-muted">USDC to</span> <span className="font-semibold">{payee(i.recipient, grants, known)}</span>{i.purpose && <span className="text-muted">, {i.purpose}</span>}</span>
                {tx && <a className="text-xs font-semibold underline" href={explorer(tx)} target="_blank" rel="noreferrer">Transaction</a>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function payee(address: string, grants: GrantLite[], known: { label: string; address: string }[]) {
  return known.find((k) => k.address === address)?.label ?? grants.flatMap((g) => g.onChain?.recipients ?? []).find((r) => r.address === address)?.label ?? short(address);
}

type Act = (fn: () => Promise<string | { text: string; tx?: string } | void>) => Promise<boolean>;
type Step = (i: string, path: string, body?: object, plan?: string) => Promise<{ hash: string | null; amount?: string }>;

function IntentCard({ i, grants, known, busy, act, step, base, sign, explorer }: {
  i: Intent; grants: GrantLite[]; known: { label: string; address: string }[]; busy: boolean; act: Act; step: Step; base: string;
  sign: (xdr: string) => Promise<string>; explorer: (hash: string) => string;
}) {
  // The ten-minute window is for approving a quote. An approved plan stays on the card until it completes:
  // its bridge leg alone takes about twenty minutes.
  const [plan, setPlan] = useState<Plan | null>(i.plan && (i.plan.status === "approved" || (i.plan.status === "quoted" && Date.parse(i.plan.expiresAt) > Date.now())) ? i.plan : null);
  const phase = phaseOf(i);
  const ph = PHASE[phase] ?? PHASE.OPEN!;
  const g = grants.find((x) => x.id === i.grant);
  const c = i.chain;
  const pctFunded = c ? Math.min(100, (Number(c.reserved) / Number(i.amount)) * 100) : 0;
  const takesFunds = c?.state === "Open" && phase !== "EXPIRED" && Number(c.remaining) > 0;
  const releasable = c?.state === "Open" && (phase === "EXPIRED" || RELEASABLE.has(c.blocker));

  const quote = () => act(async () => { setPlan(await api<Plan>(`${base}/intents/${i.id}/funding-plans`, {})); });
  const settle = () => act(async () => {
    const r = await api<Intent | { xdr: string }>(`${base}/intents/${i.id}/settle`, {});
    if ("xdr" in r) {
      const hash = await sign(r.xdr);
      await api(`${base}/intents/${i.id}/receipts`, { hash });
      return { text: `Settled: ${i.amount} USDC paid, signed by you.`, tx: hash };
    }
    if (r.status === "settled") return { text: `Settled: exactly ${i.amount} USDC paid by ${g?.label ?? "the grant"}'s key. No owner signature.`, tx: r.settleTx ?? undefined };
    throw new Error(`Not settled: ${(r.reason ?? r.status).toLowerCase().replaceAll("_", " ")}.`);
  });

  return (
    <article id={`intent-${i.id}`} className="panel flex scroll-mt-24 flex-col overflow-hidden bg-surface">
      <div className="flex items-start justify-between gap-3 border-b-[1.5px] border-ink p-5">
        <div className="min-w-0">
          <p className="num text-4xl">{i.amount}<span className="ml-1.5 text-lg">USDC</span></p>
          <p className="mt-1 text-sm">to <span className="font-semibold">{payee(i.recipient, grants, known)}</span>{i.purpose && <span className="text-muted">, {i.purpose}</span>}</p>
        </div>
        <span className={`chip shrink-0 ${ph.tone}`}>{ph.label}</span>
      </div>
      <div className="space-y-3 border-b-[1.5px] border-ink p-5">
        <div>
          <div className="flex justify-between text-sm"><span className="font-semibold">Reserved on chain</span><span className="num text-base">{c?.reserved ?? "0"} of {i.amount}</span></div>
          <div className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-ink/10 ring-1 ring-ink/20" role="meter" aria-label="Reserved" aria-valuemin={0} aria-valuemax={Number(i.amount)} aria-valuenow={Number(c?.reserved ?? 0)}>
            <div className="h-full rounded-full bg-ink transition-[width] duration-700 motion-reduce:transition-none" style={{ width: `${pctFunded}%` }} />
          </div>
        </div>
        <dl className="grid grid-cols-2 gap-2 text-xs text-muted">
          <div><dt>Deadline</dt><dd className="font-semibold text-ink">{deadline(i.expiresAt)}</dd></div>
          <div><dt>Settled by</dt><dd className="font-semibold text-ink">{g ? `${g.label}'s key` : "You"}</dd></div>
        </dl>
        {c && c.state === "Open" && c.blocker !== "OK" && BLOCKER[c.blocker] && phase !== "PARTIALLY_FUNDED" && phase !== "OPEN" && <p className="text-sm font-semibold text-caution">{BLOCKER[c.blocker]}</p>}
        {i.reason && i.status === "open" && <p className="text-xs text-muted">Last attempt: {i.reason.toLowerCase().replaceAll("_", " ")}</p>}
      </div>

      {plan && takesFunds && <PlanView plan={plan} intent={i} busy={busy} act={act} step={step} base={base} sign={sign} setPlan={setPlan} />}

      <div className="flex flex-wrap gap-2 p-5">
        {i.status === "draft" && <button className="btn btn-primary" disabled={busy} onClick={() => act(async () => ({ text: "Opened on Stellar.", tx: (await step(i.id, "open-drafts")).hash ?? undefined }))}>Open intent</button>}
        {takesFunds && !plan && <button className="btn btn-primary" disabled={busy} onClick={quote}>Plan funding</button>}
        {phase === "FUNDED" && <button className="btn btn-primary" disabled={busy} onClick={settle}>{g ? "Settle with the agent's key" : "Settle (you sign)"}</button>}
        {releasable && <button className="btn btn-primary" disabled={busy} onClick={() => act(async () => ({ text: "Released. Its reservation is free cash again.", tx: (await step(i.id, "release-drafts")).hash ?? undefined }))}>Release</button>}
        {(i.status === "draft" || c?.state === "Open") && <button className="btn btn-secondary" disabled={busy} onClick={() => act(async () => {
          const r = await step(i.id, "cancel-drafts");
          return r.hash ? { text: "Cancelled. The reservation is free cash again and the budget is returned. Nothing was paid.", tx: r.hash } : "Draft discarded.";
        })}>Cancel</button>}
      </div>
      {i.receipts.length > 0 && (
        <ol className="mt-auto space-y-1 border-t border-line px-5 py-3 text-xs">
          {i.receipts.map((r) => (
            <li key={r.txHash + r.kind} className="flex justify-between gap-3">
              <span>{KIND[r.kind] ?? r.kind}{r.amount && r.kind !== "open" ? ` ${r.amount} USDC` : ""}{r.kind === "settle" && r.by !== "owner" ? " by the agent's key" : ""}</span>
              <a className="font-semibold underline" href={explorer(r.txHash)} target="_blank" rel="noreferrer">{short(r.txHash)}</a>
            </li>
          ))}
        </ol>
      )}
    </article>
  );
}

/** The deterministic quote: options to compare, exclusions with reasons, then each approved step to sign. */
function PlanView({ plan, intent, busy, act, step, base, sign, setPlan }: {
  plan: Plan; intent: Intent; busy: boolean; act: Act; step: Step; base: string; sign: (xdr: string) => Promise<string>; setPlan: (p: Plan | null) => void;
}) {
  const chosen = plan.status === "approved" ? plan.options.find((o) => o.id === plan.chosen) : null;
  const done = (kind: string) => intent.receipts.some((r) => r.kind === kind);
  if (chosen) {
    // Cash legs first; a borrow leg lands in the wallet and is then deposited like any other.
    const reserve = chosen.legs.find((l) => l.kind === "reserve_cash");
    const borrow = chosen.legs.find((l) => l.kind === "borrow");
    const bridge = chosen.legs.find((l) => l.kind === "bridge");
    const deposit = chosen.legs.filter((l) => l.kind === "deposit").reduce((s, l) => s + Number(l.usdc), 0);
    const arrived = intent.bridges?.some((b) => b.plan === plan.id && b.state === "COMPLETE");
    return (
      <div className="border-b-[1.5px] border-ink bg-ground p-5 text-sm">
        <p className="font-semibold">Approved: {chosen.label}</p>
        <ol className="mt-3 space-y-2">
          {reserve && <li className="flex items-center justify-between gap-3"><span>Reserve {reserve.usdc} USDC of treasury cash</span>
            <button className="btn btn-secondary min-h-9 px-3 text-xs" disabled={busy || done("reserve")} onClick={() => act(async () => ({ text: `Reserved ${reserve.usdc} USDC for this intent.`, tx: (await step(intent.id, "reserve-drafts", { amount: reserve.usdc }, plan.id)).hash ?? undefined }))}>{done("reserve") ? "Done" : "Reserve"}</button></li>}
          {borrow && <li className="flex items-center justify-between gap-3"><span>Borrow {borrow.usdc} USDC: {borrow.label}</span>
            {borrow.routeId === "xoxno"
              ? <button className="btn btn-secondary min-h-9 px-3 text-xs" disabled={busy} onClick={() => act(async () => { await borrowOnXoxno(borrow.usdc, sign, () => {}); return `Borrowed ${borrow.usdc} USDC on XOXNO to your wallet. This is debt you repay on XOXNO; deposit it next.`; })}>Borrow</button>
              : <Link className="btn btn-secondary min-h-9 px-3 text-xs" href={BORROW_PAGE[borrow.routeId ?? ""] ?? "/markets"}>Open {borrow.network}</Link>}</li>}
          {bridge && <BridgeStep leg={bridge} plan={plan} intent={intent} busy={busy} act={act} base={base} sign={sign} />}
          {deposit > 0 && <li className="flex items-center justify-between gap-3"><span>Deposit {intent.chain?.remaining ?? deposit} USDC from your wallet into this intent{bridge && !arrived ? ", once the bridged USDC arrives" : ""}</span>
            <button className="btn btn-primary min-h-9 px-3 text-xs" disabled={busy || (!!bridge && !arrived)} onClick={() => act(async () => {
              const r = await step(intent.id, "deposit-drafts", {}, plan.id);
              return { text: `Deposited ${r.amount} USDC straight into the intent.`, tx: r.hash ?? undefined };
            })}>Deposit</button></li>}
        </ol>
        <p className="mt-3 text-xs text-muted">Each step is signed in your wallet. The intent is funded only when the contract shows the full amount reserved.</p>
      </div>
    );
  }
  const open = plan.status === "quoted" && Date.parse(plan.expiresAt) > Date.now();
  return (
    <div className="border-b-[1.5px] border-ink bg-ground p-5 text-sm">
      <div className="flex items-baseline justify-between gap-3">
        <p className="font-semibold">Funding plan, revision {plan.revision}</p>
        <span className="font-mono text-[11px] text-muted" title={plan.hash}>{plan.hash.slice(0, 10)}</span>
      </div>
      <p className="mt-1 text-xs text-muted">{plan.note}</p>
      <ul className="mt-3 space-y-3">
        {plan.options.map((o) => (
          <li key={o.id} className={`rounded-xl border-[1.5px] bg-surface p-3 ${o.id === plan.recommended ? "border-ink" : "border-line"}`}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="font-semibold">{o.label}{o.id === plan.recommended && <span className="ml-2 chip border-ink bg-stellar text-[11px]">Least new debt</span>}</p>
                <p className="mt-1 text-xs text-muted">{o.legs.filter((l) => !(l.kind === "deposit" && (l.source?.startsWith("borrow:") || l.source?.startsWith("bridge:")))).map((l) => l.kind === "reserve_cash" ? `${l.usdc} from treasury cash` : l.kind === "deposit" ? `${l.usdc} from your wallet` : l.kind === "bridge" ? `${l.usdc} of your own USDC bridged (${l.network})` : `${l.usdc} borrowed (${l.network}${l.borrowApy != null ? `, ${(l.borrowApy * 100).toFixed(2)}% variable` : ""})`).join(" + ")}</p>
                {o.usdcUncovered !== "0" && <p className="mt-1 text-xs font-semibold text-caution">Leaves {o.usdcUncovered} USDC missing</p>}
                {o.usdcNewDebt !== "0" && <p className="mt-1 text-xs">New debt {o.usdcNewDebt} USDC{o.fees !== "0" ? `, fees ${o.fees}` : ""}. Your collateral can be liquidated by the lender.</p>}
              </div>
              {open && o.executable && o.usdcUncovered === "0" && <button className="btn btn-primary min-h-9 shrink-0 px-3 text-xs" disabled={busy}
                onClick={() => act(async () => { setPlan(await api<Plan>(`${base}/intents/${intent.id}/funding-plans/${plan.id}/approve`, { hash: plan.hash, option: o.id })); })}>Approve</button>}
            </div>
          </li>
        ))}
      </ul>
      {plan.excluded.length > 0 && (
        <details className="mt-3 text-xs text-muted">
          <summary className="cursor-pointer font-semibold">{plan.excluded.length} route{plan.excluded.length > 1 ? "s" : ""} excluded</summary>
          <ul className="mt-2 space-y-1">{plan.excluded.map((e) => <li key={e.routeId}><span className="font-semibold text-ink">{e.label}:</span> {e.reasons.join(" ")}</li>)}</ul>
        </details>
      )}
      {!open && <button className="mt-3 text-xs font-semibold underline" disabled={busy} onClick={() => setPlan(null)}>Quote expired. Ask for a fresh plan.</button>}
    </div>
  );
}

/**
 * The bridge step of an approved plan: the owner sends their own USDC from Base or Solana to their own
 * Stellar wallet with Circle CCTP, signs the receipt on Stellar, then deposits it. Equora builds each
 * transaction and tracks the transfer; every one is signed in the owner's wallet.
 */
function BridgeStep({ leg, plan, intent, busy, act, base, sign }: {
  leg: Leg; plan: Plan; intent: Intent; busy: boolean; act: Act; base: string; sign: (xdr: string) => Promise<string>;
}) {
  const { solana, solanaWallet } = useSession();
  const from = leg.routeId === "solana-wallet" ? "Solana" : "Base";
  const direction = from === "Solana" ? "sol_to_stellar" : "to_stellar";
  const b = [...(intent.bridges ?? [])].reverse().find((x) => x.plan === plan.id && !["BURN_FAILED", "BLOCKED"].includes(x.state))
    ?? [...(intent.bridges ?? [])].reverse().find((x) => x.plan === plan.id);
  const gross = leg.gross ?? leg.usdc;
  const failed = b && (b.state === "BURN_FAILED" || b.state === "BLOCKED");

  /** Records the burn as a transfer, then ties it to this plan. A hash that could not be recorded is shown so it can be tracked. */
  const record = async (hash: string) => {
    try {
      const t = await api<{ id: string }>("/api/transfers", { direction, burnTx: hash });
      await api(`${base}/intents/${intent.id}/bridges`, { plan: plan.id, transfer: t.id });
    } catch { throw new Error(`Sent but not recorded. Track it on the Transfers page with this hash: ${hash}`); }
  };
  const sendIt = () => act(async () => {
    if (direction === "sol_to_stellar") {
      if (!solana || !solanaWallet) throw new Error("Connect your linked Solana wallet first.");
      const net = await api<{ solanaChain: string }>("/api/bridge/config");
      // A one-time key for Circle's event record: made here, never sent anywhere, co-signs the burn.
      const event = await newEventAccount();
      const tx = await api<{ transaction: string }>("/api/bridge/burn", { direction, amount: gross, eventAccount: event.address });
      await record(await signAndSendSolana(solanaWallet.name, solana, tx.transaction, { chain: net.solanaChain, coSigners: [event] }));
    } else {
      const { calls } = await api<{ calls: PreparedCall[] }>("/api/bridge/burn", { direction, amount: gross });
      for (const [i, call] of calls.entries()) {
        let recorded = Promise.resolve();
        await send(call, (hash) => { if (i === calls.length - 1) recorded = record(hash); });
        await recorded;
      }
    }
    return `Sent ${gross} USDC from your ${from} wallet. Circle attests it next; this card follows it.`;
  });
  const receive = () => act(async () => {
    const url = `/api/transfers/${b!.transfer}/mint`;
    const { xdr } = await api<{ xdr?: string }>(url);
    if (!xdr) throw new Error("This transfer is not waiting to be received.");
    const hash = await sign(xdr);
    await api(url, { mintTx: hash });
    return { text: "Received on Stellar. Equora checks the mint, then the deposit step opens.", tx: hash };
  });

  return (
    <li className="space-y-1">
      <div className="flex items-center justify-between gap-3">
        <span>Send {gross} USDC of your own from {from} to your Stellar wallet (Circle CCTP){leg.fees && leg.fees !== "0" ? `, fee up to ${leg.fees}` : ""}</span>
        {(!b || failed) && <button className="btn btn-secondary min-h-9 shrink-0 px-3 text-xs" disabled={busy} onClick={sendIt}>{failed ? "Send again" : `Send from ${from}`}</button>}
        {b?.state === "ATTESTED" && <button className="btn btn-primary min-h-9 shrink-0 px-3 text-xs" disabled={busy} onClick={receive}>Receive on Stellar</button>}
        {b?.state === "COMPLETE" && <span className="chip shrink-0 border-room text-room">Arrived</span>}
      </div>
      {b && <p className={`text-xs ${failed ? "text-danger" : "text-muted"}`}>{BRIDGE_STATE[b.state] ?? b.state}{b.arrived && b.state === "COMPLETE" ? ` ${b.arrived} USDC.` : ""}{b.error ? ` ${b.error}` : ""}</p>}
    </li>
  );
}

function NewIntent({ grants, known, busy, onCreate }: {
  grants: GrantLite[]; known: { label: string; address: string }[]; busy: boolean;
  onCreate: (body: { grant: string | null; recipient: string; amount: string; purpose?: string; ttlMinutes: number }) => Promise<boolean>;
}) {
  const live = grants.filter((g) => g.status === "active" && g.onChain && !g.onChain.expired);
  const [open, setOpen] = useState(false);
  const [grant, setGrant] = useState<string>(live[0]?.id ?? "");
  const options = grant ? live.find((g) => g.id === grant)?.onChain?.recipients ?? [] : known;
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("5");
  const [purpose, setPurpose] = useState("");
  const [minutes, setMinutes] = useState("60");
  const recipient = to || options[0]?.address || "";
  if (!open) return (
    <button className="flex min-h-56 flex-col items-center justify-center gap-2 rounded-[1.5rem] border-2 border-dashed border-ink/40 p-6 font-bold transition-colors hover:border-ink hover:bg-stellar" onClick={() => setOpen(true)}>
      <span aria-hidden="true" className="wide text-4xl font-black">+</span>New liquidity intent
    </button>
  );
  return (
    <article className="panel bg-surface p-5">
      <h3 className="wide text-xl font-black">New intent</h3>
      <p className="mt-1 text-xs text-muted">An exact obligation on Stellar: this payee, this amount, by this deadline. Fund it from cash, your wallet or one loan; it pays once, in full, or not at all.</p>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="col-span-2 text-sm text-muted">Settled by
          <select className="field" value={grant} onChange={(e) => { setGrant(e.target.value); setTo(""); }}>
            {live.map((g) => <option key={g.id} value={g.id}>{g.label}&apos;s key, up to {g.onChain!.maxPerPayment} USDC</option>)}
            <option value="">You (owner only)</option>
          </select>
        </label>
        <label className="col-span-2 text-sm text-muted">Payee
          {options.length > 0
            ? <select className="field" value={recipient} onChange={(e) => setTo(e.target.value)}>{options.map((r) => <option key={r.address} value={r.address}>{r.label ?? short(r.address)}</option>)}</select>
            : <input className="field font-mono text-xs" placeholder="G…" value={to} onChange={(e) => setTo(e.target.value.trim())} />}
        </label>
        <label className="text-sm text-muted">Amount (USDC)<input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} /></label>
        <label className="text-sm text-muted">Deadline (minutes)<input className="field" inputMode="numeric" value={minutes} onChange={(e) => setMinutes(e.target.value.trim())} /></label>
        <label className="col-span-2 text-sm text-muted">Purpose (optional, no personal data)<input className="field" maxLength={40} placeholder="invoice INV-2048" value={purpose} onChange={(e) => setPurpose(e.target.value)} /></label>
      </div>
      <div className="mt-4 flex gap-3">
        <button className="btn btn-primary" disabled={busy || !recipient || !amount} onClick={() => onCreate({ grant: grant || null, recipient, amount, purpose: purpose || undefined, ttlMinutes: Number(minutes) }).then((ok) => ok && setOpen(false))}>Open intent</button>
        <button className="btn btn-secondary" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </article>
  );
}
