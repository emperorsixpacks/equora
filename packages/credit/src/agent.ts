/**
 * The autonomous treasury agent: owner-approved obligations and operating policy, and the scheduled
 * cycle that acts on them with no chat and no new owner signature for local steps.
 *
 * One cycle: claim the account's lease → observe the chain → `assess()` → for each action, check the
 * lease still holds, then act with the grant's own key (open, reserve, settle) or raise an exact
 * funding plan for the owner (shortfall) → read every effect back from chain → record the run.
 * Retries are safe: an occurrence opens one intent ever (unique key → idempotency key → on-chain
 * digest), a hash is journaled before broadcast, and settlement is claimed once and one-shot on chain.
 * The agent never borrows, withdraws, bridges or touches the owner's wallet.
 */
import { randomUUID } from "node:crypto";
import { CreditError, allows, digest, fromRaw, toRaw, validAccount } from "./index";
import type { CreditService, Router } from "./service";
import type { AccountRow, AlertInput, ObligationRow, OccurrenceRow } from "./store";
import {
  ROUTES, amountMessage, assess, dueDates, obligationMessage, occurrenceKey, policyFromJson, policyJson, policyMessage, validatePolicy, verifyStellarMessage,
  type Action, type OperatingPolicy, type Snapshot,
} from "./treasury";

const LEASE_SECS = 120;
/** Occurrences are created this far ahead, so the console shows what is coming. */
const HORIZON_MS = 7 * 86_400_000;
const MAX_LABEL = 40;
const PLAN_FRESH_MS = 8 * 60_000;

export interface AgentDeps {
  svc: CreditService;
  /** Funding routes for one owner: the same router the Accounts page quotes with. */
  routerFor: (owner: string) => Promise<Router>;
  /** Shown in every approval message the owner signs. */
  origin: string;
}

type Step = { at: string; action: string; occurrence?: string; ok: boolean; detail: string; tx?: string };

/**
 * Why the agent may not be doing its job, in plain codes: its clock stopped, its last run failed, a run
 * is stuck past its lease, the chain could not be read, the account is paused on chain, or no live grant
 * can settle. Empty means healthy. Only meaningful while the agent is on.
 */
export function degradedReasons(o: {
  state: { enabled: boolean; nextRunAt: string | null; lastOutcome: string | null; leaseHolder: string | null; leaseExpiresAt: string | null };
  running: boolean; intervalSecs: number; chainRead: boolean; paused: boolean; liveGrant: boolean; now?: number;
}): string[] {
  if (!o.state.enabled) return [];
  const now = o.now ?? Date.now();
  const out: string[] = [];
  if (o.state.nextRunAt && Date.parse(o.state.nextRunAt) < now - Math.max(180, 3 * o.intervalSecs) * 1000) out.push("CLOCK_STOPPED");
  if (o.state.lastOutcome === "FAILED_RECOVERABLE") out.push("LAST_RUN_FAILED");
  if (o.state.leaseHolder && o.state.leaseExpiresAt && !o.running) out.push("RUN_INTERRUPTED");
  if (!o.chainRead) out.push("CHAIN_UNREADABLE");
  if (o.paused) out.push("ACCOUNT_PAUSED");
  if (!o.liveGrant) out.push("NO_LIVE_GRANT");
  return out;
}

function label(v: unknown, what: string) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > MAX_LABEL || /[\u0000-\u001f<>]/.test(s)) throw new CreditError("INVALID_INPUT", `${what} must be 1-${MAX_LABEL} plain characters.`);
  return s;
}
const int = (v: unknown, d: number, lo: number, hi: number, what: string) => {
  const n = v === undefined || v === null || v === "" ? d : Number(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new CreditError("INVALID_INPUT", `${what} must be a whole number from ${lo} to ${hi}.`);
  return n;
};

export function createTreasuryAgent(d: AgentDeps) {
  const { svc } = d;
  const { store, chain: credit, env } = svc;
  const network = env;

  async function ownAccount(owner: string, id: string) {
    const a = await store.account(env, owner, id);
    if (!a) throw new CreditError("NOT_FOUND", "No such account for this wallet.");
    return a;
  }

  /** Every due date up to the horizon gets its row, once. */
  async function schedule(a: AccountRow, obligations: ObligationRow[]) {
    for (const o of obligations.filter((x) => x.status === "active")) {
      for (const due of dueDates({ firstDueAt: new Date(o.firstDueAt), intervalDays: o.intervalDays, maxOccurrences: o.maxOccurrences }, Date.now() + HORIZON_MS)) {
        await store.addOccurrence({ obligationId: o.id, seq: due.seq, dueAt: due.dueAt, key: occurrenceKey({ env, accountId: a.id, obligationId: o.id, revision: 1, dueAt: due.dueAt }) });
      }
    }
  }

  const occurrenceView = (o: OccurrenceRow) => ({
    id: o.id, seq: o.seq, dueAt: o.dueAt, status: o.status, reason: o.reason, intent: o.intentRow, updatedAt: o.updatedAt,
    amount: o.amount === null ? null : fromRaw(BigInt(o.amount)), amountSetAt: o.amountSetAt,
  });
  /** What one occurrence pays: the bill's amount, or for a variable bill the owner's signed amount (null until signed). */
  const payable = (ob: ObligationRow, o: OccurrenceRow) => (ob.variable ? (o.amount === null ? null : BigInt(o.amount)) : BigInt(ob.amount));

  // ----- One cycle -----

  async function runAccount(accountId: string, trigger: string, holder: string) {
    const a = await store.accountById(accountId);
    if (!a) return { outcome: "NOT_FOUND" };
    const fence = await store.claimLease(a.id, holder, LEASE_SECS);
    if (fence === null) return { outcome: "LEASED_ELSEWHERE" };
    const startedAt = new Date();
    const run = (await store.addTreasuryRun(a.id, trigger, fence))!;
    const steps: Step[] = [];
    const note = (s: Omit<Step, "at">) => steps.push({ at: new Date().toISOString(), ...s });
    let policy: OperatingPolicy | null = null;
    let outcome = "NO_ACTION";
    let snapshot: unknown = null;
    let seenGrants: Snapshot["grants"] | null = null;
    try {
      const pRow = await store.activePolicy(a.id);
      if (!pRow) { outcome = "NO_POLICY"; return { outcome }; }
      policy = policyFromJson(pRow.policy);
      const obligations = await store.obligations(a.id);
      await schedule(a, obligations);
      const byId = new Map(obligations.map((o) => [o.id, o]));
      const live = (await store.liveOccurrences(a.id)).filter((o) => byId.get(o.obligationId)?.status === "active" || o.status === "open");

      // Observe: the chain is the authority for balances, grants and intents.
      const [acct, grantRows] = await Promise.all([credit.account(a.contract), store.grants(a.id)]);
      const grants: Snapshot["grants"] = {};
      for (const g of grantRows) grants[g.id] = g.grantId && g.status !== "pending" ? await credit.grant(a.contract, g.grantId).then((v) => (v ? { ...v, id: g.grantId! } : null)) : null;
      seenGrants = grants;
      const intents: Snapshot["intents"] = {};
      for (const o of live) {
        if (!o.intentRow) continue;
        const row = await store.intent(a.id, o.intentRow);
        intents[o.intentRow] = row?.intentId ? await credit.intent(a.contract, BigInt(row.intentId)) : null;
        // Reconcile first: a settled or closed intent ends its occurrence.
        const c = intents[o.intentRow];
        if (c && c.state !== "Open") {
          await store.setOccurrence(o.id, { status: c.state === "Settled" ? "settled" : "closed", reason: c.state === "Settled" ? null : c.state.toUpperCase() });
          await store.closeApprovals(o.intentRow, "closed");
          await svc.intents.get(a.owner, a.id, o.intentRow).catch(() => null); // copies the terminal state to the row
        }
      }
      const open = live.filter((o) => !(o.intentRow && intents[o.intentRow] && intents[o.intentRow]!.state !== "Open"));
      const s: Snapshot = {
        now: acct.ledgerTime, account: { balance: acct.balance, reserved: acct.reserved, floor: acct.policy.floor, paused: acct.policy.paused }, policy,
        occurrences: open.map((o) => {
          const ob = byId.get(o.obligationId)!;
          return {
            id: o.id, dueAt: BigInt(Math.floor(Date.parse(o.dueAt) / 1000)), status: o.status as "scheduled" | "open" | "blocked", intentRow: o.intentRow,
            obligation: { amount: payable(ob, o), cap: BigInt(ob.amount), recipient: ob.recipient, grantRow: ob.grantRow, leadMinutes: ob.leadMinutes, graceMinutes: ob.graceMinutes, label: ob.label },
          };
        }),
        grants, intents,
      };
      const verdict = assess(s);
      snapshot = {
        ledgerTime: Number(acct.ledgerTime), balance: fromRaw(acct.balance), reserved: fromRaw(acct.reserved), floor: fromRaw(acct.policy.floor),
        free: fromRaw(verdict.free), remainingDue: fromRaw(verdict.remainingDue), shortfall: fromRaw(verdict.shortfall), topUp: fromRaw(verdict.topUp),
        policyRevision: pRow.revision, occurrences: open.length,
        actions: verdict.actions.map((x) => ({ ...x, ...("amount" in x ? { amount: fromRaw(x.amount) } : {}), ...("missing" in x ? { missing: fromRaw(x.missing) } : {}), ...("deadline" in x ? { deadline: Number(x.deadline) } : {}) })),
      };

      let acted = false, waiting = false, blocked = false;
      for (const act of verdict.actions) {
        if (!(await store.holdsLease(a.id, fence))) { note({ action: "lease", ok: false, detail: "Lost the lease; stopping before the next step." }); outcome = "FENCED"; break; }
        const r = await perform(a, act, byId, open, grants, intents, policy, note);
        acted ||= r === "acted"; waiting ||= r === "waiting"; blocked ||= r === "blocked";
      }
      if (outcome !== "FENCED") outcome = acted ? "ACTED" : waiting ? "WAIT_OWNER" : blocked ? "BLOCKED" : "NO_ACTION";
      await report(a, acct, verdict, policy).catch((e) => note({ action: "report", ok: false, detail: (e as Error).message.split("\n")[0]! }));
      return { outcome, steps };
    } catch (e) {
      outcome = "FAILED_RECOVERABLE";
      note({ action: "run", ok: false, detail: e instanceof CreditError ? `${e.code}: ${e.message}` : (e as Error).message.split("\n")[0]!.slice(0, 200) });
      return { outcome, steps };
    } finally {
      await store.finishTreasuryRun(run.id, { outcome, snapshot, steps, ms: Date.now() - startedAt.getTime() });
      if (outcome !== "FENCED") await syncAlerts(a, outcome, steps, seenGrants).catch(() => {});
      // A settlement or reservation usually unlocks the next step: look again soon rather than in a full interval.
      const next = outcome === "ACTED" ? 15 : policy?.intervalSecs ?? 300;
      await store.finishLease(a.id, fence, outcome, next, startedAt);
    }
  }

  /**
   * Owner-visible alerts from the state this run left behind, deduplicated by key in the store: a
   * shortage per intent and amount, a blocked payment per reason, a grant ending before a payment is
   * due, and a failed run. A run that failed keeps the alerts it could not re-check.
   */
  async function syncAlerts(a: AccountRow, outcome: string, steps: Step[], grants: Snapshot["grants"] | null) {
    const out: AlertInput[] = [];
    if (outcome === "FAILED_RECOVERABLE" || !grants) {
      const kept = (await store.alerts(a.id, 50)).filter((x) => !x.resolvedAt && x.kind !== "run-failed");
      out.push(...kept.map(({ key, kind, severity, title, detail }) => ({ key, kind, severity, title, detail })));
      const why = [...steps].reverse().find((x) => !x.ok)?.detail ?? "unknown error";
      out.push({ key: "run-failed", kind: "run-failed", severity: "warning", title: "The agent's last run failed", detail: `${why}. It retries on schedule; nothing was assumed done.` });
      return store.syncAlerts(a.id, out);
    }
    const obligations = new Map((await store.obligations(a.id)).map((o) => [o.id, o]));
    for (const ap of await store.approvals(a.id, "open")) {
      const s = ap.summary ?? {};
      out.push({ key: `shortfall:${ap.intentRow}:${s.missing}`, kind: "shortfall", severity: "warning", title: `${s.missing} USDC short for ${s.obligation}`, detail: `Due by ${new Date(Number(s.deadline) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC. Review the funding plan; nothing moves until you sign.` });
    }
    const now = Date.now();
    for (const o of await store.liveOccurrences(a.id)) {
      const ob = obligations.get(o.obligationId);
      if (!ob) continue;
      // A variable bill with no signed amount: raised a day before it may open, so there is time to sign.
      if (ob.variable && o.amount === null && !o.intentRow && o.status === "scheduled" && Date.parse(o.dueAt) - ob.leadMinutes * 60_000 - 86_400_000 <= now)
        out.push({ key: `amount-needed:${o.id}`, kind: "amount-needed", severity: "warning", title: `Set the amount for ${ob.label}`, detail: `Due ${o.dueAt.slice(0, 16).replace("T", " ")} UTC, up to ${fromRaw(BigInt(ob.amount))} USDC. The agent pays nothing until you sign the exact amount.` });
      if (o.status === "blocked") out.push({ key: `blocked:${o.id}:${o.reason}`, kind: "blocked", severity: "danger", title: `${ob.label} cannot be paid`, detail: `${(o.reason ?? "BLOCKED").toLowerCase().replaceAll("_", " ")}. Fix the grant or pause the bill.` });
      const g = grants[ob.grantRow];
      const until = g ? Number(g.terms.validUntil) * 1000 : null;
      if (until !== null && o.status !== "blocked" && until < Date.parse(o.dueAt) + ob.graceMinutes * 60_000)
        out.push({ key: `grant-ending:${ob.grantRow}:${until}`, kind: "grant-ending", severity: until < now ? "danger" : "warning", title: "The agent's grant ends before a bill is due", detail: `It ends ${new Date(until).toISOString().slice(0, 10)}; ${ob.label} is due ${o.dueAt.slice(0, 10)}. Give the agent a new grant.` });
    }
    // One per key, so two payments under one ending grant raise one alert.
    return store.syncAlerts(a.id, [...new Map(out.map((x) => [x.key, x])).values()]);
  }

  /** One action, with its effect read back from chain. Returns what it amounted to. */
  async function perform(
    a: AccountRow, act: Action, byId: Map<string, ObligationRow>, occ: OccurrenceRow[], grants: Snapshot["grants"], intents: Snapshot["intents"],
    policy: OperatingPolicy, note: (s: Omit<Step, "at">) => void,
  ): Promise<"acted" | "waiting" | "blocked" | "none"> {
    const o = occ.find((x) => x.id === act.occurrence)!;
    const ob = byId.get(o.obligationId)!;
    try {
      if (act.kind === "block") {
        if (o.status !== "blocked" || o.reason !== act.reason) await store.setOccurrence(o.id, { status: o.intentRow ? o.status : "blocked", reason: act.reason });
        note({ action: "blocked", occurrence: o.id, ok: false, detail: act.reason });
        return "blocked";
      }
      if (act.kind === "wait") { note({ action: "wait", occurrence: o.id, ok: true, detail: act.reason }); return "waiting"; }

      if (act.kind === "open") {
        const g = (await store.grant(a.id, ob.grantRow))!;
        const sealed = await store.sealedSecret(g.id);
        if (!sealed || !g.grantId) { await store.setOccurrence(o.id, { status: "blocked", reason: "GRANT_REVOKED" }); note({ action: "open", occurrence: o.id, ok: false, detail: "GRANT_REVOKED" }); return "blocked"; }
        const ttlMinutes = Math.max(5, Math.ceil((Number(act.deadline) - Math.floor(Date.now() / 1000)) / 60));
        // The idempotency key comes from the occurrence key: a retry finds the same draft and digest.
        const draft = await svc.intents.draft(a.owner, a.id, {
          grant: g.id, recipient: ob.recipient, amount: fromRaw(act.amount), purpose: ob.label, ttlMinutes,
          idempotencyKey: `occ-${o.key.slice(0, 40)}`, by: "agent",
        });
        const row = (await store.intent(a.id, draft.intent.id))!;
        await store.setOccurrence(o.id, { intentRow: row.id });
        let hash = row.openTx;
        const onChain = await credit.intentByDigest(a.contract, row.digest);
        if (onChain === null && !hash) {
          const sent = await credit.delegateOpen({
            contract: a.contract, grantId: g.grantId, sealedSecret: sealed, key: svc.signerKey(), digest: row.digest, recipient: row.recipient,
            target: BigInt(row.amount), expiresAt: BigInt(row.expiresAt), onSubmitted: async (h) => { await store.setIntent(row.id, { openTx: h }); },
          });
          hash = sent.hash;
          if (sent.status !== "CONFIRMED") { note({ action: "open", occurrence: o.id, ok: false, detail: "Submitted; not confirmed yet. The next cycle reconciles it.", tx: hash }); return "waiting"; }
        }
        if (!hash) {
          // On chain but no hash recorded (a crash between broadcast and journal): adopt it by digest.
          await store.setIntent(row.id, { status: "open", intentId: onChain!, reason: null });
        } else await svc.intents.confirm(a.owner, a.id, row.id, hash);
        await store.setOccurrence(o.id, { status: "open", reason: null });
        note({ action: "open", occurrence: o.id, ok: true, detail: `Opened ${fromRaw(act.amount)} USDC to ${ob.label}; the full amount is committed against the grant.`, tx: hash ?? undefined });
        return "acted";
      }

      const row = (await store.intent(a.id, act.intentRow))!;
      if (act.kind === "reserve") {
        const g = (await store.grant(a.id, row.grantRow!))!;
        const sealed = await store.sealedSecret(g.id);
        if (!sealed) { note({ action: "reserve", occurrence: o.id, ok: false, detail: "GRANT_REVOKED" }); return "blocked"; }
        const sent = await credit.delegateReserve({
          contract: a.contract, grantId: g.grantId!, intentId: BigInt(row.intentId!), amount: act.amount, ref: digest(`agent-reserve:${row.id}:${act.amount}:${Date.now()}`),
          sealedSecret: sealed, key: svc.signerKey(), onSubmitted: async () => {},
        });
        if (sent.status !== "CONFIRMED") { note({ action: "reserve", occurrence: o.id, ok: false, detail: "Submitted; not confirmed yet.", tx: sent.hash }); return "waiting"; }
        const v = await svc.intents.confirm(a.owner, a.id, row.id, sent.hash);
        note({ action: "reserve", occurrence: o.id, ok: true, detail: `Reserved ${fromRaw(act.amount)} USDC of free treasury cash; ${v.chain?.remaining ?? "?"} USDC still missing.`, tx: sent.hash });
        return "acted";
      }

      if (act.kind === "quote") {
        // One open approval per shortage: requote only when the quote aged out or the gap changed.
        const latest = await store.latestPlan(row.id);
        const fresh = latest && (latest.status === "approved" || (latest.status === "quoted" && Date.parse(latest.createdAt) > Date.now() - PLAN_FRESH_MS)) && latest.quote.remaining === act.missing.toString();
        if (fresh && latest.status === "approved") { note({ action: "funding", occurrence: o.id, ok: true, detail: `The owner approved ${latest.chosen}; waiting for their signed funding step.` }); return "waiting"; }
        const p = fresh ? latest : await svc.intents.plan(a.owner, a.id, row.id, filterRoutes(await d.routerFor(a.owner), policy), {});
        const quote = (fresh ? latest.quote : p) as any;
        const options = (quote.options as any[]).filter((x) => x.legs.every((l: any) => l.kind !== "borrow" || BigInt(l.amount) <= policy.maxNewDebt) || x.id === "own-funds");
        const summary = {
          intent: row.id, occurrence: o.id, obligation: ob.label, missing: fromRaw(act.missing), deadline: Number(row.expiresAt),
          recommended: quote.recommended, options: options.map((x) => ({ id: x.id, newDebt: x.usdcNewDebt, leavesMissing: x.usdcUncovered, executable: x.executable, legs: x.legs.map((l: any) => `${l.kind} ${l.usdc}`) })),
          excluded: (quote.excluded ?? []).map((x: any) => ({ route: x.routeId, why: x.reasons })),
          note: "Nothing moves until you approve one option and sign each step yourself. Equora never borrows for you.",
        };
        const ap = await store.addApproval({ accountId: a.id, intentRow: row.id, planId: (fresh ? latest : p).id, summary });
        note({ action: "funding", occurrence: o.id, ok: true, detail: `${fromRaw(act.missing)} USDC missing; approval ${ap.id.slice(0, 8)} raised with ${summary.options.length} option(s).` });
        return "waiting";
      }

      if (act.kind === "settle") {
        const v = await svc.intents.settle(a.owner, a.id, row.id) as Awaited<ReturnType<CreditService["intents"]["get"]>>;
        if (v.status === "settled") {
          await store.setOccurrence(o.id, { status: "settled", reason: null });
          await store.closeApprovals(row.id, "closed");
          note({ action: "settle", occurrence: o.id, ok: true, detail: `Paid exactly ${v.amount} USDC to ${ob.label} with the grant's key; no owner signature.`, tx: v.settleTx ?? undefined });
          return "acted";
        }
        note({ action: "settle", occurrence: o.id, ok: false, detail: `${v.status}${v.reason ? `: ${v.reason}` : ""}`, tx: v.settleTx ?? undefined });
        return "waiting";
      }
    } catch (e) {
      const code = e instanceof CreditError ? e.code : "ERROR";
      note({ action: act.kind, occurrence: o.id, ok: false, detail: `${code}: ${(e as Error).message.split("\n")[0]!.slice(0, 200)}` });
      // A refused open is a blocker for this occurrence until something changes; anything else retries next cycle.
      if (act.kind === "open" && e instanceof CreditError && !["SIMULATION_FAILED", "NOT_CONFIRMED", "TX_REJECTED"].includes(code)) await store.setOccurrence(o.id, { status: "blocked", reason: code });
      return "blocked";
    }
    return "none";
  }

  async function variableOccurrence(owner: string, id: string, occurrenceId: string, value: unknown) {
    const a = await ownAccount(owner, id);
    const o = await store.occurrence(a.id, occurrenceId);
    const ob = o && (await store.obligation(a.id, o.obligationId));
    if (!o || !ob) throw new CreditError("NOT_FOUND", "No such payment.");
    if (!ob.variable) throw new CreditError("FIXED_AMOUNT", "This bill has a fixed amount.");
    if (ob.status !== "active") throw new CreditError("BILL_PAUSED", "This bill is paused.");
    if (o.intentRow || !["scheduled", "blocked"].includes(o.status)) throw new CreditError("ALREADY_OPEN", "The agent already opened this payment; its amount can no longer change.");
    if (Date.parse(o.dueAt) + ob.graceMinutes * 60_000 - 5 * 60_000 <= Date.now()) throw new CreditError("MISSED_DEADLINE", "This payment's deadline has passed.");
    let amount: bigint;
    try { amount = toRaw(String(value ?? "")); } catch { throw new CreditError("INVALID_INPUT", "The amount must be a USDC amount."); }
    if (amount <= 0n) throw new CreditError("INVALID_INPUT", "The amount must be above zero. Skip the payment if nothing is owed.");
    if (amount > BigInt(ob.amount)) throw new CreditError("OVER_BILL_CAP", `This bill allows at most ${fromRaw(BigInt(ob.amount))} USDC per payment.`);
    return { a, ob, o, amount };
  }
  const amountText = (a: AccountRow, ob: ObligationRow, o: OccurrenceRow, amount: bigint) =>
    amountMessage({ origin: d.origin, network, contract: a.contract, label: ob.label, recipient: ob.recipient, dueAt: new Date(o.dueAt), key: o.key, amount, cap: BigInt(ob.amount) });

  /** Only the routes the owner's policy allows, and never a route the policy forbids by debt. */
  function filterRoutes(router: Router, policy: OperatingPolicy): Router {
    const allowed = new Set<string>(policy.routes);
    return async (net) => (await router(net)).filter((r) => allowed.has(r.id));
  }

  /** The day's deterministic summary, once per UTC day. Planned figures are kept apart from actual ones. */
  async function report(a: AccountRow, acct: Awaited<ReturnType<typeof credit.account>>, v: ReturnType<typeof assess>, policy: OperatingPolicy) {
    const day = new Date().toISOString().slice(0, 10);
    const [runs, approvals, intents, occ] = await Promise.all([store.treasuryRuns(a.id, 50), store.approvals(a.id, "open"), store.intents(a.id, 20), store.liveOccurrences(a.id)]);
    const since = Date.now() - 86_400_000;
    const done = runs.filter((r) => Date.parse(r.startedAt) > since).flatMap((r) => (r.steps ?? []).filter((s: Step) => s.ok && s.tx).map((s: Step) => ({ action: s.action, tx: s.tx, at: s.at, detail: s.detail })));
    await store.addReport(a.id, day, {
      day, generatedAt: new Date().toISOString(), network,
      actual: { balance: fromRaw(acct.balance), reserved: fromRaw(acct.reserved), floor: fromRaw(acct.policy.floor), free: fromRaw(v.free) },
      obligations: { upcoming: occ.length, remainingDue: fromRaw(v.remainingDue), shortfall: fromRaw(v.shortfall), cashTargetTopUp: fromRaw(v.topUp) },
      settled: intents.filter((i) => i.status === "settled" && Date.parse(i.updatedAt) > since).map((i) => ({ amount: fromRaw(BigInt(i.amount)), tx: i.settleTx, purpose: i.purpose })),
      actions: done, openApprovals: approvals.length,
      note: "Figures under 'actual' are read from Stellar now. Shortfall and top-up are plans, not cash. Loans, if any, are shown in the monitor separately.",
      policy: policyJson(policy),
    });
  }

  // ----- Owner operations -----

  const agent = {
    runAccount,

    /** Runs every account that is due, one at a time, within a time budget. */
    async tick(holder = `tick-${randomUUID().slice(0, 8)}`, budgetMs = 45_000) {
      const started = Date.now();
      const done: { account: string; outcome: string }[] = [];
      for (const id of await store.dueAgents(env, 10)) {
        if (Date.now() - started > budgetMs) break;
        const r = await runAccount(id, "schedule", holder);
        done.push({ account: id, outcome: r.outcome });
      }
      return done;
    },

    async view(owner: string, id: string) {
      const a = await ownAccount(owner, id);
      await schedule(a, await store.obligations(a.id));
      const [state, policy, obligations, approvals, runs, reports, grants, alerts] = await Promise.all([
        store.agentState(a.id), store.activePolicy(a.id), store.obligations(a.id), store.approvals(a.id), store.treasuryRuns(a.id, 15), store.reports(a.id, 3), store.grants(a.id), store.alerts(a.id),
      ]);
      const chainGrants = await Promise.all(grants.filter((g) => g.grantId).map(async (g) => ({ row: g, chain: await credit.grant(a.contract, g.grantId!).catch(() => undefined) })));
      const acct = await credit.account(a.contract).catch(() => null);
      const p = policy && policyFromJson(policy.policy);
      const running = !!state.leaseHolder && !!state.leaseExpiresAt && Date.parse(state.leaseExpiresAt) > Date.now();
      return {
        network,
        state: {
          enabled: state.enabled, nextRunAt: state.nextRunAt, lastRunAt: state.lastRunAt, lastOutcome: state.lastOutcome, running, wakeReason: state.wakeReason,
          paused: acct?.policy.paused ?? null,
          degraded: degradedReasons({ state, running, intervalSecs: p?.intervalSecs ?? 300, chainRead: !!acct && chainGrants.every((g) => g.chain !== undefined), paused: acct?.policy.paused ?? false,
            liveGrant: chainGrants.some(({ row, chain: g }) => row.status === "active" && g && g.status !== "Revoked" && Number(g.terms.validUntil) * 1000 > Date.now() && allows(g.terms, "settle")) }),
        },
        alerts: alerts.map(({ id, kind, severity, title, detail, firstAt, lastAt, seen, resolvedAt }) => ({ id, kind, severity, title, detail, firstAt, lastAt, seen, resolvedAt })),
        policy: policy && { id: policy.id, revision: policy.revision, approvedAt: policy.approvedAt, ...policyJson(policyFromJson(policy.policy)) },
        authority: chainGrants.map(({ row, chain: g }) => ({
          grant: row.id, label: row.label, grantId: row.grantId, status: g?.status === "Revoked" ? "revoked" : row.status,
          actions: g ? (["pay", "open", "reserve", "settle"] as const).filter((x) => allows(g.terms, x)) : [], legacy: g?.terms.actions === null,
          validUntil: g ? Number(g.terms.validUntil) : null, maxPerPayment: g ? fromRaw(g.terms.maxPerPayment) : null,
          windowLeft: g ? fromRaw(g.terms.periodCap - g.windowSpent - g.windowCommitted) : null,
        })),
        obligations: await Promise.all(obligations.map(async (o) => ({
          id: o.id, label: o.label, recipient: o.recipient, amount: fromRaw(BigInt(o.amount)), variable: o.variable, grant: o.grantRow, firstDueAt: o.firstDueAt,
          intervalDays: o.intervalDays, maxOccurrences: o.maxOccurrences, leadMinutes: o.leadMinutes, graceMinutes: o.graceMinutes, status: o.status,
          approvedAt: o.approvedAt, occurrences: (await store.occurrences(o.id)).map(occurrenceView),
        }))),
        approvals: approvals.map((x) => ({ id: x.id, status: x.status, intent: x.intentRow, plan: x.planId, createdAt: x.createdAt, resolvedAt: x.resolvedAt, ...x.summary })),
        runs: runs.map((r) => ({ id: r.id, trigger: r.trigger, outcome: r.outcome, startedAt: r.startedAt, ms: r.ms, snapshot: r.snapshot, steps: r.steps })),
        reports,
      };
    },

    /** The text to sign for a new policy revision. Signing activates it; nothing is on chain. */
    async policyDraft(owner: string, id: string, input: Record<string, unknown>) {
      const a = await ownAccount(owner, id);
      const p = validatePolicy(input ?? {});
      const row = await store.addPolicyDraft(a.id, policyJson(p), (revision) => policyMessage({ origin: d.origin, network, contract: a.contract, revision, policy: p }));
      return { draft: row.id, revision: row.revision, message: row.message, policy: policyJson(p) };
    },
    async policyConfirm(owner: string, id: string, draftId: unknown, signature: unknown) {
      const a = await ownAccount(owner, id);
      const row = typeof draftId === "string" ? await store.policyRow(a.id, draftId) : null;
      if (!row || row.status !== "draft") throw new CreditError("NOT_FOUND", "No such policy draft.");
      if (!verifyStellarMessage(owner, row.message, signature)) throw new CreditError("BAD_SIGNATURE", "That is not your Stellar wallet's signature over this policy.");
      const active = await store.activePolicy(a.id);
      if (active && active.revision > row.revision) throw new CreditError("STALE_DRAFT", "A newer policy is already active.");
      const done = await store.activatePolicy(a.id, row.id, signature as string);
      if (!done) throw new CreditError("NOT_FOUND", "No such policy draft.");
      await store.wakeAgent(a.id, "policy-changed");
      return { revision: done.revision, approvedAt: done.approvedAt };
    },

    /** An obligation draft and the exact text the owner signs to approve it. */
    async obligationDraft(owner: string, id: string, input: Record<string, unknown>) {
      const a = await ownAccount(owner, id);
      const g = typeof input.grant === "string" ? await store.grant(a.id, input.grant) : null;
      if (!g?.grantId || g.status !== "active") throw new CreditError("NOT_FOUND", "Choose an active grant for the agent.");
      const cg = await credit.grant(a.contract, g.grantId);
      if (!cg || cg.status === "Revoked") throw new CreditError("GRANT_REVOKED", "That grant is revoked.");
      if (cg.terms.actions === null) throw new CreditError("ACCOUNT_TOO_OLD", "This account was made before per-action grants. Create a new account for the agent.");
      if (!allows(cg.terms, "settle")) throw new CreditError("GRANT_CANNOT_SETTLE", "That grant cannot settle intents. Give the agent a grant with OPEN, RESERVE and SETTLE.");
      if (!validAccount(input.recipient) || !cg.terms.recipients.includes(input.recipient as string)) throw new CreditError("RECIPIENT_NOT_ALLOWED", "The payee must be one of the grant's recipients.");
      const variable = input.variable === true;
      // For a variable bill this is the cap: no single payment may be more.
      const amount = toRaw(String(input.amount ?? ""));
      if (amount > cg.terms.maxPerPayment) throw new CreditError("PER_PAYMENT_LIMIT", `The grant allows at most ${fromRaw(cg.terms.maxPerPayment)} USDC per payment.`);
      const firstDueAt = new Date(String(input.firstDueAt ?? ""));
      if (Number.isNaN(firstDueAt.getTime()) || firstDueAt.getTime() < Date.now() - 60_000 || firstDueAt.getTime() > Date.now() + 366 * 86_400_000) throw new CreditError("INVALID_INPUT", "The first due date must be now or within a year.");
      const intervalDays = input.intervalDays === undefined || input.intervalDays === null || input.intervalDays === "" ? null : int(input.intervalDays, 7, 1, 31, "The interval in days");
      const terms = {
        label: label(input.label, "The obligation name"), recipient: input.recipient as string, amount, grantId: g.grantId, firstDueAt, intervalDays,
        maxOccurrences: intervalDays === null ? 1 : int(input.maxOccurrences, 4, 1, 52, "The number of payments"),
        leadMinutes: int(input.leadMinutes, 60, 0, 7 * 24 * 60, "The lead time in minutes"),
        graceMinutes: int(input.graceMinutes, 60, 10, 7 * 24 * 60, "The grace period in minutes"),
        ...(variable ? { variable: true } : {}),
      };
      const row = (await store.addObligation({ accountId: a.id, grantRow: g.id, ...terms, message: obligationMessage({ origin: d.origin, network, contract: a.contract, terms }) }))!;
      return { draft: row.id, message: row.message };
    },
    async obligationConfirm(owner: string, id: string, obligationId: string, signature: unknown) {
      const a = await ownAccount(owner, id);
      const row = await store.obligation(a.id, obligationId);
      if (!row || row.status !== "draft") throw new CreditError("NOT_FOUND", "No such obligation draft.");
      if (!verifyStellarMessage(owner, row.message, signature)) throw new CreditError("BAD_SIGNATURE", "That is not your Stellar wallet's signature over this obligation.");
      const done = (await store.activateObligation(a.id, row.id, signature as string))!;
      await schedule(a, [done]);
      await store.wakeAgent(a.id, "obligation-approved");
      return { id: done.id, status: done.status, occurrences: (await store.occurrences(done.id)).map(occurrenceView) };
    },
    /** Stops future occurrences. Intents already open stay open until settled, cancelled or released. */
    async obligationPause(owner: string, id: string, obligationId: string) {
      const a = await ownAccount(owner, id);
      const row = await store.obligation(a.id, obligationId);
      if (!row || row.status === "draft") throw new CreditError("NOT_FOUND", "No such obligation.");
      for (const o of await store.occurrences(row.id)) if (o.status === "scheduled" || (o.status === "blocked" && !o.intentRow)) await store.setOccurrence(o.id, { status: "skipped", reason: "OWNER_PAUSED" });
      return store.setObligation(row.id, "paused");
    },

    /**
     * A variable bill's amount for one occurrence: the exact text to sign. Nothing is recorded until the
     * owner's signature over this text comes back to `amountConfirm`.
     */
    async amountDraft(owner: string, id: string, occurrenceId: string, value: unknown) {
      const { a, ob, o, amount } = await variableOccurrence(owner, id, occurrenceId, value);
      return { occurrence: o.id, amount: fromRaw(amount), message: amountText(a, ob, o, amount) };
    },
    async amountConfirm(owner: string, id: string, occurrenceId: string, value: unknown, signature: unknown) {
      const { a, ob, o, amount } = await variableOccurrence(owner, id, occurrenceId, value);
      const message = amountText(a, ob, o, amount);
      if (!verifyStellarMessage(owner, message, signature)) throw new CreditError("BAD_SIGNATURE", "That is not your Stellar wallet's signature over this amount.");
      const done = await store.setOccurrenceAmount(o.id, amount, message, signature as string);
      if (!done) throw new CreditError("ALREADY_OPEN", "The agent already opened this payment; its amount can no longer change.");
      await store.wakeAgent(a.id, "amount-signed");
      return occurrenceView(done);
    },
    /** The owner skips one payment (nothing owed this time). Only before it opens. */
    async skipOccurrence(owner: string, id: string, occurrenceId: string) {
      const a = await ownAccount(owner, id);
      const o = await store.occurrence(a.id, occurrenceId);
      if (!o) throw new CreditError("NOT_FOUND", "No such payment.");
      if (o.intentRow || !["scheduled", "blocked"].includes(o.status)) throw new CreditError("ALREADY_OPEN", "This payment is already open; cancel its intent instead.");
      return occurrenceView((await store.setOccurrence(o.id, { status: "skipped", reason: "OWNER_SKIPPED" }))!);
    },

    /** Asks for a run on the next clock tick. It does nothing itself; the scheduler acts within the signed policy. */
    async wake(owner: string, id: string, reason: string) {
      const a = await ownAccount(owner, id);
      const s = await store.agentState(a.id);
      if (!s.enabled) throw new CreditError("AGENT_OFF", "The agent is off. Start it on the Accounts page.");
      await store.wakeAgent(a.id, reason);
      return { queued: true, nextRunAt: (await store.agentState(a.id)).nextRunAt };
    },
    async start(owner: string, id: string) {
      const a = await ownAccount(owner, id);
      if (!(await store.activePolicy(a.id))) throw new CreditError("NO_POLICY", "Approve an operating policy first.");
      return store.setAgentEnabled(a.id, true);
    },
    /** Local stop: no new agent actions. It does not revoke the grant; revoke it on chain to stop the key itself. */
    async stop(owner: string, id: string) {
      const a = await ownAccount(owner, id);
      return store.setAgentEnabled(a.id, false);
    },
    /** One cycle now, in this request. A run already in progress elsewhere is not doubled. */
    async runNow(owner: string, id: string) {
      const a = await ownAccount(owner, id);
      const s = await store.agentState(a.id);
      if (!s.enabled) throw new CreditError("AGENT_OFF", "Start the agent first.");
      return runAccount(a.id, "owner-run-now", `owner-${randomUUID().slice(0, 8)}`);
    },
    async rejectApproval(owner: string, id: string, approvalId: string) {
      const a = await ownAccount(owner, id);
      const ap = await store.approval(a.id, approvalId);
      if (!ap) throw new CreditError("NOT_FOUND", "No such approval.");
      if (ap.status !== "open") throw new CreditError("APPROVAL_CLOSED", "This approval is no longer open.");
      await store.setPlan(ap.planId, "declined");
      return store.setApproval(ap.id, "rejected");
    },
  };
  return agent;
}
export type TreasuryAgent = ReturnType<typeof createTreasuryAgent>;
export { ROUTES };
