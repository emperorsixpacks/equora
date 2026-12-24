/**
 * Equora's own limits on a Kamino obligation (plan V2 §6 "Risk and pilot limits"). Kamino enforces its
 * own LTV and liquidation rules on chain; these are stricter preparation rules on top, never a substitute.
 * Inputs are Kamino's SDK obligation figures (USD decimal strings). Uses decimal.js, not floats.
 */
import Decimal from "decimal.js";

export interface KaminoPolicyInput {
  /** Sum of collateral that counts toward borrowing (SDK userTotalCollateralDeposit), USD. */
  collateralUsd: string;
  /** Debt after Kamino's borrow factors (SDK userTotalBorrowBorrowFactorAdjusted), USD. */
  debtAdjustedUsd: string;
  /** The collateral reserve's maximum initial LTV, percent. */
  protocolLtvPct: number;
  /** Equora's cap as a fraction, e.g. "0.35". */
  policyLtv: string;
  /** Pilot cap left across every route, USDC raw units. */
  capLeftRaw: bigint;
  /** The obligation holds assets outside Equora's registry. */
  hasUnsupported: boolean;
}

const USDC = new Decimal(1_000_000);

/** Why a USDC borrow of `amountRaw` must not be prepared. USDC is valued at 1 USD and borrow factor 100%. */
export function kaminoBorrowBlockers(p: KaminoPolicyInput, amountRaw: bigint): string[] {
  const blockers: string[] = [];
  if (amountRaw <= 0n) blockers.push("amount must be positive");
  if (p.hasUnsupported) blockers.push("this Kamino loan holds assets Equora does not track");
  if (amountRaw > p.capLeftRaw) blockers.push("exceeds the pilot loan cap");
  const coll = new Decimal(p.collateralUsd);
  if (coll.lte(0)) { blockers.push("no collateral supplied"); return blockers; }
  const after = new Decimal(p.debtAdjustedUsd).plus(new Decimal(amountRaw.toString()).div(USDC)).div(coll);
  if (after.gt(p.policyLtv)) blockers.push("exceeds Equora's LTV cap");
  if (after.gt(new Decimal(p.protocolLtvPct).div(100))) blockers.push("exceeds Kamino's maximum LTV for this collateral");
  return blockers;
}

/** Most USDC (raw) a borrow may ask for under both caps and the pilot cap, rounded down. */
export function kaminoMaxBorrow(p: KaminoPolicyInput): bigint {
  if (p.hasUnsupported) return 0n;
  const coll = new Decimal(p.collateralUsd);
  const cap = Decimal.min(new Decimal(p.policyLtv), new Decimal(p.protocolLtvPct).div(100));
  const room = coll.mul(cap).minus(p.debtAdjustedUsd).mul(USDC).floor();
  const byLtv = room.gt(0) ? BigInt(room.toFixed(0)) : 0n;
  return byLtv < p.capLeftRaw ? byLtv : p.capLeftRaw > 0n ? p.capLeftRaw : 0n;
}

/** Why withdrawing collateral worth `withdrawUsd` must not be prepared while debt is outstanding. */
export function kaminoWithdrawBlockers(p: KaminoPolicyInput, withdrawUsd: string): string[] {
  const debt = new Decimal(p.debtAdjustedUsd);
  if (debt.lte(0)) return [];
  const left = new Decimal(p.collateralUsd).minus(withdrawUsd);
  if (left.lte(0)) return ["repay the loan before withdrawing all collateral"];
  return debt.div(left).gt(p.policyLtv) ? ["would exceed Equora's LTV cap"] : [];
}
