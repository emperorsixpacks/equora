/**
 * The treasury agent's deterministic core: the owner's operating policy, signed approvals, obligation
 * occurrences and the decision for one cycle. Pure functions over observed state; no I/O, no model.
 *
 * Authority is layered. The grant on chain decides what the agent's key can do at all (OPEN, RESERVE,
 * SETTLE, recipients, caps, expiry). The operating policy, signed by the owner, narrows what the agent
 * chooses to do inside that. The agent never borrows, withdraws, bridges or moves the owner's wallet
 * funds: shortfalls become exact funding plans that the owner approves and signs.
 */
import { createHash } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { CreditError, allows, fromRaw, toRaw, type GrantView, type IntentView } from "./index";
import { canonical } from "./planner";

export const ROUTES = ["wallet", "base-wallet", "solana-wallet", "xoxno", "base-morpho", "solana-kamino"] as const;
export type RouteId = (typeof ROUTES)[number];

/** Application rules only. Nothing here is enforced by the contract; the grant is. */
export interface OperatingPolicy {
  v: 1;
  /** Free cash the owner wants kept above the protected floor; shown as a top-up target, never a loan. */
  cashTarget: bigint;
  /** The agent opens no obligation above this, even if the grant would allow it. */
  maxPayment: bigint;
  /** New debt the agent may propose per plan (the owner still signs every loan). 0: propose cash only. */
  maxNewDebt: bigint;
  /** Funding routes the agent may propose. */
  routes: RouteId[];
  autoOpen: boolean;
  autoReserve: boolean;
  autoSettle: boolean;
  /** Seconds between scheduled cycles (60 for the demo, 300 for a conservative deployment). */
  intervalSecs: number;
}

export const DEFAULT_POLICY: OperatingPolicy = {
  v: 1, cashTarget: 0n, maxPayment: 50_000_000n, maxNewDebt: 0n, routes: ["wallet", "base-wallet", "solana-wallet", "xoxno"],
  autoOpen: true, autoReserve: true, autoSettle: true, intervalSecs: 60,
};

const bool = (v: unknown, d: boolean) => (v === undefined ? d : v === true ? true : v === false ? false : bad("Switches must be true or false."));
function bad(msg: string): never { throw new CreditError("INVALID_POLICY", msg); }
const usdc = (v: unknown, d: bigint, what: string) => {
  if (v === undefined || v === null || v === "") return d;
  try { return toRaw(String(v)); } catch { return bad(`${what} must be a USDC amount.`); }
};

/** Validates owner input into a full policy. Unknown routes and out-of-range values are refused. */
export function validatePolicy(input: Record<string, unknown>): OperatingPolicy {
  const routes = input.routes === undefined ? DEFAULT_POLICY.routes : input.routes;
  if (!Array.isArray(routes) || !routes.length || routes.some((r) => !ROUTES.includes(r as RouteId)) || new Set(routes).size !== routes.length)
    bad(`Routes must be some of: ${ROUTES.join(", ")}.`);
  const intervalSecs = input.intervalSecs === undefined ? DEFAULT_POLICY.intervalSecs : Number(input.intervalSecs);
  if (!Number.isInteger(intervalSecs) || intervalSecs < 60 || intervalSecs > 3600) bad("The run interval must be 60 to 3600 seconds.");
  const p: OperatingPolicy = {
    v: 1,
    cashTarget: usdc(input.cashTarget, DEFAULT_POLICY.cashTarget, "The cash target"),
    maxPayment: usdc(input.maxPayment, DEFAULT_POLICY.maxPayment, "The largest payment"),
    maxNewDebt: usdc(input.maxNewDebt, DEFAULT_POLICY.maxNewDebt, "The largest new loan"),
    routes: routes as RouteId[], intervalSecs,
    autoOpen: bool(input.autoOpen, true), autoReserve: bool(input.autoReserve, true), autoSettle: bool(input.autoSettle, true),
  };
  if (p.maxPayment <= 0n) bad("The largest payment must be above zero.");
  // Equora's pilot cap on new debt across every route.
  if (p.maxNewDebt > 250_000_000n) bad("The pilot allows at most 25 USDC of new debt.");
  return p;
}
export const policyJson = (p: OperatingPolicy) => ({
  ...p, cashTarget: fromRaw(p.cashTarget), maxPayment: fromRaw(p.maxPayment), maxNewDebt: fromRaw(p.maxNewDebt),
});
export const policyFromJson = (j: any): OperatingPolicy => validatePolicy(j);

// ----- Owner approvals: plain text the owner's Stellar wallet signs (SEP-53) -----

/** The exact text for one policy revision. Signing it authorises no transaction. */
export function policyMessage(o: { origin: string; network: string; contract: string; revision: number; policy: OperatingPolicy }) {
  const p = o.policy;
  return [
    `${o.origin}: approve the Equora agent's operating policy. This signs no transaction.`,
    `Account: ${o.contract} (Stellar ${o.network})`,
    `Revision: ${o.revision}`,
    `Largest payment: ${fromRaw(p.maxPayment)} USDC. Free cash target: ${fromRaw(p.cashTarget)} USDC above the floor.`,
    `New debt it may propose: ${fromRaw(p.maxNewDebt)} USDC per plan; every loan still needs your signature.`,
    `Routes: ${p.routes.join(", ")}. Opens: ${p.autoOpen ? "yes" : "no"}. Reserves: ${p.autoReserve ? "yes" : "no"}. Settles: ${p.autoSettle ? "yes" : "no"}.`,
    `Runs every ${p.intervalSecs} s. Policy hash: ${digestOf(policyJson(p))}`,
  ].join("\n");
}

export interface ObligationTerms {
  label: string; recipient: string; amount: bigint; grantId: number; firstDueAt: Date;
  intervalDays: number | null; maxOccurrences: number; leadMinutes: number; graceMinutes: number;
  /** A variable bill: `amount` is the most any one payment may be; the owner signs each exact amount. */
  variable?: boolean;
}
/** The exact text for one obligation. Each occurrence becomes one intent the agent may open and settle. */
export function obligationMessage(o: { origin: string; network: string; contract: string; terms: ObligationTerms }) {
  const t = o.terms;
  const when = t.intervalDays === null ? `once, due ${t.firstDueAt.toISOString()}`
    : `every ${t.intervalDays} day(s) from ${t.firstDueAt.toISOString()}, at most ${t.maxOccurrences} times`;
  return [
    `${o.origin}: approve an obligation for the Equora agent. This signs no transaction.`,
    `Account: ${o.contract} (Stellar ${o.network}), grant ${t.grantId}`,
    t.variable
      ? `Pay up to ${fromRaw(t.amount)} USDC to ${t.recipient} (${t.label}), ${when}. You sign each payment's exact amount before it is due; without it the agent pays nothing.`
      : `Pay ${fromRaw(t.amount)} USDC to ${t.recipient} (${t.label}), ${when}.`,
    `The agent may open each payment ${t.leadMinutes} min before it is due and must settle it within ${t.graceMinutes} min after.`,
    // Fixed bills hash exactly as before variable bills existed.
    `Terms hash: ${digestOf({ ...t, variable: t.variable ? true : undefined, amount: t.amount.toString(), firstDueAt: t.firstDueAt.toISOString() })}`,
  ].join("\n");
}

/**
 * The exact text for one variable bill's amount. It binds the occurrence (by its permanent key), the
 * payee and the amount, so a signature can never be moved to another bill, date or figure.
 */
export function amountMessage(o: { origin: string; network: string; contract: string; label: string; recipient: string; dueAt: Date; key: string; amount: bigint; cap: bigint }) {
  return [
    `${o.origin}: approve the amount of one bill for the Equora agent. This signs no transaction.`,
    `Account: ${o.contract} (Stellar ${o.network})`,
    `Pay exactly ${fromRaw(o.amount)} USDC to ${o.recipient} (${o.label}), due ${o.dueAt.toISOString()}. The bill's cap is ${fromRaw(o.cap)} USDC.`,
    `Payment: ${o.key}`,
  ].join("\n");
}

const digestOf = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");

/** SEP-53: Stellar wallets sign the SHA-256 of a prefixed message. */
export function verifyStellarMessage(account: string, message: string, signatureB64: unknown): boolean {
  if (!StrKey.isValidEd25519PublicKey(account) || typeof signatureB64 !== "string") return false;
  try {
    const sig = Buffer.from(signatureB64, "base64");
    if (sig.length !== 64) return false;
    return Keypair.fromPublicKey(account).verify(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest(), sig);
  } catch { return false; }
}

// ----- Occurrences -----

/** Stable for ever: retries, restarts and duplicate triggers all land on the same row. */
export const occurrenceKey = (o: { env: string; accountId: string; obligationId: string; revision: number; dueAt: Date }) =>
  digestOf({ v: 1, env: o.env, account: o.accountId, obligation: o.obligationId, revision: o.revision, due: o.dueAt.toISOString() });

/** Due dates up to `untilMs`, by sequence number from 1. */
export function dueDates(o: { firstDueAt: Date; intervalDays: number | null; maxOccurrences: number }, untilMs: number) {
  const out: { seq: number; dueAt: Date }[] = [];
  for (let seq = 1; seq <= (o.intervalDays === null ? 1 : o.maxOccurrences); seq++) {
    const at = o.firstDueAt.getTime() + (seq - 1) * (o.intervalDays ?? 0) * 86_400_000;
    if (at > untilMs) break;
    out.push({ seq, dueAt: new Date(at) });
  }
  return out;
}

// ----- One cycle's decision -----

export interface Snapshot {
  /** Ledger time, seconds. */
  now: bigint;
  account: { balance: bigint; reserved: bigint; floor: bigint; paused: boolean };
  policy: OperatingPolicy;
  /** Occurrences not yet settled or closed, oldest due first. */
  occurrences: {
    id: string; dueAt: bigint; status: "scheduled" | "open" | "blocked"; intentRow: string | null;
    /** The amount to pay; null for a variable bill whose amount the owner has not signed yet. */
    obligation: { amount: bigint | null; cap?: bigint; recipient: string; grantRow: string; leadMinutes: number; graceMinutes: number; label: string };
  }[];
  /** Chain grants by grant row id; null when the row has no live grant. */
  grants: Record<string, (GrantView & { id: number }) | null>;
  /** Live intents by intent row id. */
  intents: Record<string, IntentView | null>;
}

export type Action =
  | { kind: "open"; occurrence: string; amount: bigint; deadline: bigint }
  | { kind: "reserve"; occurrence: string; intentRow: string; amount: bigint }
  | { kind: "quote"; occurrence: string; intentRow: string; missing: bigint }
  | { kind: "settle"; occurrence: string; intentRow: string }
  | { kind: "wait"; occurrence: string; reason: string }
  | { kind: "block"; occurrence: string; reason: string };

export interface Assessment {
  actions: Action[];
  /** Free cash a delegate may reserve now: max(0, balance - reserved - floor). */
  free: bigint;
  /** Still owed by every open or due-soon occurrence, after what is already reserved. */
  remainingDue: bigint;
  /** What is missing for them after free cash: max(0, remainingDue - free). Not a loan, not cash. */
  shortfall: bigint;
  /** The owner's free-cash target on top, as a separate top-up figure. */
  topUp: bigint;
}

/**
 * Decides one cycle from observed state. Deterministic: the same snapshot gives the same actions.
 * It funds the earliest deadline first, reserves only free cash above the floor, never counts an
 * obligation twice, and never proposes debt on its own: a shortfall becomes a quote for the owner.
 */
export function assess(s: Snapshot): Assessment {
  const p = s.policy;
  let free = s.account.balance - s.account.reserved - s.account.floor;
  if (free < 0n) free = 0n;
  const startFree = free;
  const actions: Action[] = [];
  let remainingDue = 0n;

  for (const o of s.occurrences) {
    const g = s.grants[o.obligation.grantRow] ?? null;
    const deadline = o.dueAt + BigInt(o.obligation.graceMinutes * 60);
    const opensAt = o.dueAt - BigInt(o.obligation.leadMinutes * 60);

    if (o.status === "scheduled" || (o.status === "blocked" && !o.intentRow)) {
      if (s.now < opensAt) continue;
      const amount = o.obligation.amount;
      // Counted at its cap until signed: the figure is "up to", never less than it could be.
      remainingDue += amount ?? o.obligation.cap ?? 0n;
      if (amount === null) {
        actions.push(s.now >= deadline - 300n ? { kind: "block", occurrence: o.id, reason: "MISSED_DEADLINE" } : { kind: "wait", occurrence: o.id, reason: "AMOUNT_NEEDED" });
        continue;
      }
      const why = !p.autoOpen ? "AUTO_OPEN_OFF"
        : s.now >= deadline - 300n ? "MISSED_DEADLINE"
        : amount > p.maxPayment ? "OVER_POLICY_MAX_PAYMENT"
        : !g ? "GRANT_NOT_FOUND"
        : g.status === "Revoked" ? "GRANT_REVOKED"
        : s.now >= g.terms.validUntil ? "GRANT_EXPIRED"
        : !allows(g.terms, "open") ? "GRANT_CANNOT_OPEN"
        : !g.terms.recipients.includes(o.obligation.recipient) ? "RECIPIENT_NOT_ALLOWED"
        : s.account.paused ? "ACCOUNT_PAUSED"
        : null;
      actions.push(why ? { kind: "block", occurrence: o.id, reason: why } : { kind: "open", occurrence: o.id, amount, deadline });
      continue;
    }

    const i = o.intentRow ? s.intents[o.intentRow] ?? null : null;
    if (!i || !o.intentRow) { actions.push({ kind: "wait", occurrence: o.id, reason: "INTENT_NOT_ON_CHAIN_YET" }); continue; }
    if (i.state !== "Open") continue;
    const missing = i.target - i.reserved;
    remainingDue += missing;
    if (i.blocker === "OK") {
      actions.push(p.autoSettle ? { kind: "settle", occurrence: o.id, intentRow: o.intentRow } : { kind: "wait", occurrence: o.id, reason: "AUTO_SETTLE_OFF" });
      continue;
    }
    if (i.blocker !== "NOT_FULLY_FUNDED") { actions.push({ kind: "block", occurrence: o.id, reason: i.blocker }); continue; }
    let left = missing;
    if (free > 0n && p.autoReserve && g && allows(g.terms, "reserve")) {
      const take = left < free ? left : free;
      actions.push({ kind: "reserve", occurrence: o.id, intentRow: o.intentRow, amount: take });
      free -= take;
      left -= take;
    }
    if (left > 0n) actions.push({ kind: "quote", occurrence: o.id, intentRow: o.intentRow, missing: left });
  }
  const shortfall = remainingDue > startFree ? remainingDue - startFree : 0n;
  const above = startFree > remainingDue ? startFree - remainingDue : 0n;
  return { actions, free: startFree, remainingDue, shortfall, topUp: p.cashTarget > above ? p.cashTarget - above : 0n };
}
