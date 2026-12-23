/** Rule-based warnings. Every number here is computed; no model is involved. */
import { assess, WAD } from "./index";

export interface Alert { severity: "danger" | "caution" | "info"; code: string; title: string; detail: string }
export interface AlertInput {
  collateral: bigint; debt: bigint; loanBalance: bigint;
  /** null when the oracle cannot be read. */
  price: bigint | null;
  stale: boolean; lltv: bigint; policyLtv: bigint;
}

const NEAR = (10n * WAD) / 100n; // within 10 LTV points of liquidation
const usdc = (x: bigint) => `${(Number(x) / 1e6).toFixed(2)} USDC`;
const pct = (wad: bigint) => `${(Number(wad / 10n ** 14n) / 100).toFixed(1)}%`;

export function alerts(p: AlertInput): Alert[] {
  const out: Alert[] = [];
  if (p.price === null) out.push({ severity: "caution", code: "no-price", title: "Price unavailable",
    detail: "The market's oracle cannot be read, so borrowing and withdrawals against debt are blocked. Repaying still works." });
  else if (p.stale) out.push({ severity: "caution", code: "stale", title: "Market data is out of date",
    detail: "Wait for a fresh reading before taking on more risk." });
  if (p.debt === 0n) return out;

  if (p.price !== null) {
    const r = assess(p.collateral, p.debt, p.price, p.lltv, p.policyLtv);
    // Repayment that brings the loan back to Equora's cap, rounded up.
    const toCap = p.debt - (r.value * p.policyLtv) / WAD;
    if (r.liquidatable) out.push({ severity: "danger", code: "liquidatable", title: "Your collateral can be liquidated now",
      detail: `Debt is above ${pct(p.lltv)} of collateral value. Repaying ${usdc(toCap)} would bring it back to ${pct(p.policyLtv)}.` });
    else if (r.ltv === null || r.ltv >= p.lltv - NEAR) out.push({ severity: "danger", code: "near-liquidation", title: "Close to liquidation",
      detail: `Loan is ${r.ltv === null ? "uncovered" : pct(r.ltv)} of collateral value; liquidation starts at ${pct(p.lltv)}. Repaying ${usdc(toCap)} would bring it to ${pct(p.policyLtv)}.` });
    else if (r.ltv > p.policyLtv) out.push({ severity: "caution", code: "over-cap", title: "Above Equora's cap",
      detail: `Loan is ${pct(r.ltv)} of collateral value. Repay ${usdc(toCap)}, or add collateral, to return to ${pct(p.policyLtv)}.` });

    if (!r.liquidatable && r.ltv !== null) out.push({ severity: "info", code: "price-buffer", title: "Room for the price to fall",
      detail: `Liquidation would start after a fall of about ${pct(WAD - (r.ltv * WAD) / p.lltv)} in the collateral price. Interest slowly narrows this.` });
  }
  if (p.loanBalance < p.debt) out.push({ severity: "info", code: "repay-shortfall", title: "Your Base wallet cannot close the loan yet",
    detail: `It holds ${usdc(p.loanBalance)} against ${usdc(p.debt)} of debt. Bring back or add at least ${usdc(p.debt - p.loanBalance)}, plus a little for interest.` });
  return out;
}
