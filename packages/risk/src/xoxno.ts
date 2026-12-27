/**
 * Rule-based risk for a XOXNO position: XLM collateral, USDC debt. Integer maths on the controller's
 * own WAD figures (18 decimals, USD); no model is involved. Stress rows are hypothetical price
 * falls with everything else held still, not predictions.
 */
import type { Alert } from "./alerts";

const WAD = 10n ** 18n;
const BPS = 10_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export interface XoxnoPosition {
  id: string;
  collateralXlm: bigint; debtUsdc: bigint;
  /** Controller views, USD in WAD. */
  collateralUsdWad: bigint; debtUsdWad: bigint;
  /** null when there is no debt. */
  healthWad: bigint | null; liquidatable: boolean;
}
export interface XoxnoRiskContext {
  /** Liquidation threshold for XLM on the spoke, in bps. */
  liquidationBps: bigint;
  /** Equora's cap on debt / collateral value, in bps. */
  appLtvBps: bigint;
  /** False when XOXNO's XLM or USDC price is stale or failed its checks. */
  priceOk: boolean;
  /** The owner's wallet USDC (raw 7 decimals), or null when it could not be read. */
  walletUsdc: bigint | null;
}

/** Health below this is "close to liquidation". */
export const NEAR_HEALTH = (125n * WAD) / 100n;
const usdc = (raw: bigint) => `${(Number(raw) / 1e7).toFixed(2)} USDC`;
const pct = (bps: bigint) => `${(Number(bps) / 100).toFixed(1)}%`;
const hf = (w: bigint) => (Number(w / 10n ** 14n) / 1e4).toFixed(2);

/** USD (WAD) → raw USDC at the position's own debt rate, rounded up so it never understates a repayment. */
const toUsdc = (p: XoxnoPosition, usdWad: bigint) => (p.debtUsdWad === 0n || usdWad <= 0n ? 0n : ceilDiv(usdWad * p.debtUsdc, p.debtUsdWad));

/** Debt / collateral value in bps, or null with no collateral. */
export const ltvBps = (p: XoxnoPosition) => (p.collateralUsdWad === 0n ? null : (p.debtUsdWad * BPS) / p.collateralUsdWad);

/** Repayment that brings debt back to Equora's cap. */
export const repayToCap = (p: XoxnoPosition, c: Pick<XoxnoRiskContext, "appLtvBps">) =>
  toUsdc(p, p.debtUsdWad - (p.collateralUsdWad * c.appLtvBps) / BPS);

/** How far XLM can fall before liquidation, in bps (rounded down). null with no debt. */
export function roomBps(p: XoxnoPosition) {
  if (p.healthWad === null) return null;
  if (p.healthWad <= WAD) return 0n;
  return BPS - ceilDiv(WAD * BPS, p.healthWad);
}

export function xoxnoStress(p: XoxnoPosition, c: Pick<XoxnoRiskContext, "liquidationBps">, drops: bigint[] = [1000n, 2000n, 3000n]) {
  return drops.map((dropBps) => {
    const col = (p.collateralUsdWad * (BPS - dropBps)) / BPS;
    const limit = (col * c.liquidationBps) / BPS;
    const health = p.debtUsdWad === 0n ? null : (limit * WAD) / p.debtUsdWad;
    return { dropBps, healthWad: health, liquidatable: health !== null && health < WAD, repayToSurvive: toUsdc(p, p.debtUsdWad - limit) };
  });
}

export function xoxnoAlerts(p: XoxnoPosition, c: XoxnoRiskContext): Alert[] {
  const out: Alert[] = [];
  if (!c.priceOk) out.push({ severity: "caution", code: "stale", title: "XOXNO's price is stale",
    detail: "New borrowing is blocked until it updates. Repaying, and withdrawing once debt is zero, still work." });
  if (p.debtUsdc === 0n) {
    if (p.collateralXlm > 0n) out.push({ severity: "info", code: "idle-collateral", title: "Collateral with no debt",
      detail: "Nothing is borrowed against this XLM. You can withdraw all of it at any time." });
    return out;
  }
  const ltv = ltvBps(p);
  const toCap = repayToCap(p, c);
  if (p.liquidatable || (p.healthWad !== null && p.healthWad < WAD)) out.push({ severity: "danger", code: "liquidatable", title: "This XOXNO position can be liquidated now",
    detail: `Health is ${p.healthWad === null ? "unknown" : hf(p.healthWad)}. Repaying ${usdc(toCap)} would bring debt back to ${pct(c.appLtvBps)} of collateral value.` });
  else if (p.healthWad !== null && p.healthWad < NEAR_HEALTH) out.push({ severity: "danger", code: "near-liquidation", title: "Close to liquidation on XOXNO",
    detail: `Health is ${hf(p.healthWad)}; liquidation starts at 1.00. Repaying ${usdc(toCap)} would bring debt to ${pct(c.appLtvBps)} of collateral value.` });
  else if (ltv !== null && ltv > c.appLtvBps) out.push({ severity: "caution", code: "over-cap", title: "Above Equora's cap on XOXNO",
    detail: `Debt is ${pct(ltv)} of collateral value. Repay ${usdc(toCap)}, or supply more XLM, to return to ${pct(c.appLtvBps)}.` });
  const room = roomBps(p);
  if (room !== null && room > 0n) out.push({ severity: "info", code: "price-buffer", title: "Room for XLM to fall",
    detail: `Liquidation would start after XLM falls about ${pct(room)}. Interest slowly narrows this.` });
  if (c.walletUsdc !== null && c.walletUsdc < p.debtUsdc) out.push({ severity: "info", code: "repay-shortfall", title: "Your wallet cannot close this loan yet",
    detail: `It holds ${usdc(c.walletUsdc)} against ${usdc(p.debtUsdc)} of debt. Add at least ${usdc(p.debtUsdc - c.walletUsdc)}, plus a little for interest.` });
  return out;
}
