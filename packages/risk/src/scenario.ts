/** What-if maths for previews and stress tests. Same integer rules as assess(); never shown as advice. */
import { assess, collateralValue, ORACLE_SCALE, WAD } from "./index";

export const BPS = 10_000n;
const divUp = (a: bigint, b: bigint) => (a + b - 1n) / b;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** Oracle price at which debt reaches the liquidation line. Rounded up, so it never understates risk. */
export function liquidationPrice(collateral: bigint, debt: bigint, lltv: bigint): bigint | null {
  if (debt === 0n || collateral === 0n || lltv === 0n) return null;
  return divUp(debt * ORACLE_SCALE * WAD, collateral * lltv);
}

/** USDC base units (6 decimals) for one whole collateral token. Round a liquidation price up. */
export const pricePerToken = (price: bigint, roundUp = false, decimals = 18) => {
  const one = 10n ** BigInt(decimals);
  return roundUp ? divUp(price * one, ORACLE_SCALE) : (price * one) / ORACLE_SCALE;
};

export interface Summary { value: bigint; ltv: bigint | null; liquidationPrice: bigint | null; roomBps: bigint | null; liquidatable: boolean }

/** roomBps: how far the price can fall before liquidation, rounded down. null when there is no debt. */
export function summarise(collateral: bigint, debt: bigint, price: bigint, lltv: bigint, policyLtv: bigint): Summary {
  const r = assess(collateral, debt, price, lltv, policyLtv);
  const liq = liquidationPrice(collateral, debt, lltv);
  const roomBps = debt === 0n ? null : liq === null || liq >= price ? 0n : ((price - liq) * BPS) / price;
  return { value: r.value, ltv: r.ltv, liquidationPrice: liq, roomBps, liquidatable: r.liquidatable };
}

export type Change = { action: "supply" | "borrow" | "repayPartial" | "repayFull" | "withdraw"; amount: bigint };

/** The position after one action, as the contracts would leave it if nothing else changed. */
export function after(collateral: bigint, debt: bigint, { action, amount }: Change) {
  switch (action) {
    case "supply": return { collateral: collateral + amount, debt };
    case "borrow": return { collateral, debt: debt + amount };
    case "repayPartial": return { collateral, debt: debt - min(amount, debt) };
    case "repayFull": return { collateral, debt: 0n };
    case "withdraw": return { collateral: collateral - min(amount, collateral), debt };
  }
}

/** The position if the price fell by dropBps, and the repayment that would keep it clear of liquidation. */
export function stress(collateral: bigint, debt: bigint, price: bigint, lltv: bigint, policyLtv: bigint, dropBps: bigint) {
  const fallen = (price * (BPS - dropBps)) / BPS;
  if (fallen <= 0n) throw new Error("a fall of 100% or more cannot be priced");
  const s = summarise(collateral, debt, fallen, lltv, policyLtv);
  const maxDebt = (collateralValue(collateral, fallen) * lltv) / WAD;
  return { price: fallen, ...s, repayToSurvive: debt > maxDebt ? debt - maxDebt : 0n };
}

/** Most collateral that can leave while the loan stays within policyLtv. Rounded so it never exceeds the cap. */
export function maxWithdraw(collateral: bigint, debt: bigint, price: bigint, policyLtv: bigint) {
  if (debt === 0n) return collateral;
  if (price === 0n || policyLtv === 0n) return 0n;
  // Value is floored on chain, so require the floored value to cover debt / cap.
  const keep = divUp(divUp(debt * WAD, policyLtv) * ORACLE_SCALE, price);
  return collateral > keep ? collateral - keep : 0n;
}
