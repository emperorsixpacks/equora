/**
 * The deterministic funding planner for one liquidity intent. Pure: it takes chain reads and route
 * quotes already made, and returns ordered funding legs, alternatives and exclusions under a hash.
 * Waterfall: free treasury cash, then the owner's own Stellar USDC, then either the owner's own USDC
 * on Base or Solana bridged with CCTP (cash, no debt) or at most one secured borrow leg for whatever is
 * still missing. Cash and wallet USDC already promised to another approved plan are held back. It never borrows, signs or reserves; a plan is a quote for the
 * owner to review, and only the chain's reservation makes an intent funded.
 */
import { createHash } from "node:crypto";
import { fromRaw } from "./index";
import { rank, type FundingRoute } from "./funding";

export type Leg =
  | { kind: "reserve_cash"; amount: bigint; source: "treasury" }
  | { kind: "deposit"; amount: bigint; source: "wallet" | `borrow:${string}` | `bridge:${string}` }
  | { kind: "bridge"; amount: bigint; routeId: string; label: string; network: string; settlement: FundingRoute["settlement"]; gross: string | null; fees: string; steps: string[]; risks: string[]; inApp: boolean; source: string; observedAt: string }
  | { kind: "borrow"; amount: bigint; routeId: string; label: string; network: string; settlement: FundingRoute["settlement"]; gross: string | null; fees: string; borrowApy: number | null; interest30d: string | null; steps: string[]; risks: string[]; inApp: boolean; source: string; observedAt: string };

export interface PlanOption {
  id: string;
  label: string;
  legs: Leg[];
  /** Raw USDC this option leaves missing; 0 means it fully funds the intent. */
  uncovered: bigint;
  newDebt: bigint;
  fees: string;
  interest30d: string | null;
  /** Every leg can be carried out in Equora now. */
  executable: boolean;
}

export interface PlanInput {
  intent: { row: string; target: bigint; reserved: bigint; delegated: boolean; expiresAt: bigint };
  account: { balance: bigint; reserved: bigint; floor: bigint };
  walletUsdc: bigint;
  /** Own cash promised to other approved plans and not yet moved: kept out of this plan. */
  holds?: { treasury: bigint; wallet: bigint };
  /** Borrow routes quoted for `borrowNeed(...)`. Wallet routes are ignored: the wallet is its own leg. */
  routes: FundingRoute[];
  prefs?: { useTreasury?: boolean; useWallet?: boolean };
}

export interface Plan {
  version: 1;
  intent: string;
  target: bigint;
  reserved: bigint;
  remaining: bigint;
  recommended: string | null;
  options: PlanOption[];
  excluded: { routeId: string; label: string; reasons: string[] }[];
  note: string;
}

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const pos = (v: bigint) => (v > 0n ? v : 0n);

/**
 * Cash in the treasury this intent may take. A delegated settlement must leave the account at or above
 * its protected floor, so it may only use cash above the floor; an owner-only intent may use all of it.
 */
export function treasuryUsable(i: PlanInput["intent"], a: PlanInput["account"]) {
  return pos(a.balance - a.reserved - (i.delegated ? a.floor : 0n));
}

/** What the planner asks routes to quote: the residual after the cash it will use first. */
export function borrowNeed(input: Omit<PlanInput, "routes">) {
  const p = withoutHolds(input);
  const remaining = pos(p.intent.target - p.intent.reserved);
  const cash = p.prefs?.useTreasury === false ? 0n : min(remaining, treasuryUsable(p.intent, p.account));
  const wallet = p.prefs?.useWallet === false ? 0n : min(remaining - cash, p.walletUsdc);
  // If own funds cover it, borrow alternatives keep the wallet untouched and borrow its share instead.
  return remaining - cash - wallet > 0n ? remaining - cash - wallet : remaining - cash;
}

/** The inputs with other plans' holds taken out: treasury cash counts as reserved, wallet USDC as spent. */
export function withoutHolds<T extends Omit<PlanInput, "routes">>(p: T): T {
  const h = p.holds ?? { treasury: 0n, wallet: 0n };
  return { ...p, account: { ...p.account, reserved: p.account.reserved + h.treasury }, walletUsdc: pos(p.walletUsdc - h.wallet) };
}

export function plan(input: PlanInput): Plan {
  const p = withoutHolds(input);
  const remaining = pos(p.intent.target - p.intent.reserved);
  const cash = p.prefs?.useTreasury === false ? 0n : min(remaining, treasuryUsable(p.intent, p.account));
  const walletAllowed = p.prefs?.useWallet !== false;
  const wallet = walletAllowed ? min(remaining - cash, p.walletUsdc) : 0n;
  const ownCovers = cash + wallet === remaining;
  const cashLegs: Leg[] = cash > 0n ? [{ kind: "reserve_cash", amount: cash, source: "treasury" }] : [];

  const options: PlanOption[] = [];
  if (remaining > 0n && (cash > 0n || wallet > 0n)) options.push({
    id: "own-funds", label: wallet > 0n ? "Your own USDC: treasury cash and a wallet deposit" : "Treasury cash already in the account",
    legs: [...cashLegs, ...(wallet > 0n ? [{ kind: "deposit", amount: wallet, source: "wallet" } as Leg] : [])],
    uncovered: remaining - cash - wallet, newDebt: 0n, fees: "0", interest30d: null, executable: true,
  });

  // At most one borrow leg, for the residual. With own funds covering, it replaces the wallet leg.
  const need = ownCovers ? remaining - cash : remaining - cash - wallet;
  const viaWallet = ownCovers ? 0n : wallet;
  const excluded: Plan["excluded"] = [];
  // The owner's own USDC on another chain: one bridge leg, no debt, the same residual a loan would cover.
  for (const r of rank(p.routes.filter((r) => r.debtFree && r.settlement !== "WALLET"))) {
    const reasons = [...r.blockers];
    if (need <= 0n) reasons.push("Nothing left to cover.");
    else if (r.netToAccount < need) reasons.push(`Delivers ${fromRaw(r.netToAccount)} USDC; ${fromRaw(need)} is needed.`);
    if (reasons.length) { excluded.push({ routeId: r.id, label: r.label, reasons }); continue; }
    options.push({
      id: `bridge:${r.id}`, label: r.label,
      legs: [
        ...cashLegs,
        ...(viaWallet > 0n ? [{ kind: "deposit", amount: viaWallet, source: "wallet" } as Leg] : []),
        { kind: "bridge", amount: need, routeId: r.id, label: r.label, network: r.network, settlement: r.settlement, gross: r.gross, fees: r.fees, steps: r.steps, risks: r.risks, inApp: r.inApp, source: r.source, observedAt: r.observedAt },
        { kind: "deposit", amount: need, source: `bridge:${r.id}` },
      ],
      uncovered: 0n, newDebt: 0n, fees: r.fees, interest30d: null, executable: r.inApp,
    });
  }
  for (const r of rank(p.routes.filter((r) => r.settlement !== "WALLET" && !r.debtFree))) {
    const reasons = [...r.blockers];
    if (need <= 0n) reasons.push("Nothing left to borrow.");
    else if (r.netToAccount < need) reasons.push(`Delivers ${fromRaw(r.netToAccount)} USDC; ${fromRaw(need)} is needed.`);
    if (reasons.length) { excluded.push({ routeId: r.id, label: r.label, reasons }); continue; }
    options.push({
      id: `borrow:${r.id}`, label: r.label,
      legs: [
        ...cashLegs,
        ...(viaWallet > 0n ? [{ kind: "deposit", amount: viaWallet, source: "wallet" } as Leg] : []),
        { kind: "borrow", amount: need, routeId: r.id, label: r.label, network: r.network, settlement: r.settlement, gross: r.gross, fees: r.fees, borrowApy: r.borrowApy, interest30d: r.interest30d, steps: r.steps, risks: r.risks, inApp: r.inApp, source: r.source, observedAt: r.observedAt },
        { kind: "deposit", amount: need, source: `borrow:${r.id}` },
      ],
      uncovered: 0n, newDebt: need, fees: r.fees, interest30d: r.interest30d, executable: r.inApp,
    });
  }

  // Fully funded first; then least new debt; then the order above: own funds, bridged own funds, loans.
  const full = options.filter((o) => o.uncovered === 0n && o.executable);
  const best = [...full].sort((a, b) => (a.newDebt < b.newDebt ? -1 : a.newDebt > b.newDebt ? 1 : 0))[0] ?? null;
  return {
    version: 1, intent: p.intent.row, target: p.intent.target, reserved: p.intent.reserved, remaining,
    recommended: remaining === 0n ? null : best?.id ?? null, options, excluded,
    note: remaining === 0n ? "Fully reserved. Nothing to fund."
      : best ? `A quote to review. Nothing is borrowed, moved or reserved until you sign each step yourself.${input.holds && (input.holds.treasury > 0n || input.holds.wallet > 0n) ? ` ${fromRaw(input.holds.treasury + input.holds.wallet)} USDC of your cash is held for other approved plans and not counted here.` : ""}`
      : `No route covers the remaining ${fromRaw(remaining)} USDC now. Nothing is forced: add funds or cancel the intent.`,
  };
}

/** Canonical JSON: bigints as decimal strings, keys sorted, so the same plan always hashes the same. */
export function canonical(v: unknown): string {
  if (typeof v === "bigint") return JSON.stringify(v.toString());
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().filter((k) => (v as any)[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
export const planHash = (p: Plan) => createHash("sha256").update(canonical(p)).digest("hex");

/** A plan as JSON for the API and the database: raw amounts as strings, plus decimal amounts for people. */
export function planJson(p: Plan) {
  const leg = (l: Leg) => ({ ...l, amount: l.amount.toString(), usdc: fromRaw(l.amount) });
  return {
    ...p, target: p.target.toString(), reserved: p.reserved.toString(), remaining: p.remaining.toString(), decimals: 7,
    options: p.options.map((o) => ({ ...o, legs: o.legs.map(leg), uncovered: o.uncovered.toString(), newDebt: o.newDebt.toString(), usdcUncovered: fromRaw(o.uncovered), usdcNewDebt: fromRaw(o.newDebt) })),
  };
}
