import type { ReactNode } from "react";

/** A label with a short plain-language explanation on hover or keyboard focus. */
export function Term({ children, tip }: { children: ReactNode; tip: string }) {
  return (
    <span className="group relative inline-block">
      <button type="button" className="cursor-help underline decoration-current/40 decoration-dotted underline-offset-4">{children}</button>
      <span role="tooltip" className="pointer-events-none invisible absolute bottom-full left-0 z-20 mb-2 w-64 rounded-xl bg-ink px-3 py-2 text-left text-sm font-normal leading-snug text-white opacity-0 shadow-lg transition-opacity group-focus-within:visible group-focus-within:opacity-100 group-hover:visible group-hover:opacity-100">
        {tip}
      </span>
    </span>
  );
}

export const TIPS = {
  ltv: "How much you owe as a share of what your collateral is worth. Lower is safer.",
  liquidation: "If the loan reaches this share of your collateral's value, Morpho lets others sell your collateral to repay it, plus a penalty.",
  cap: "Equora won't let you borrow past this share of your collateral's value, to leave room for the price to fall.",
  rate: "The yearly interest on what you owe. It changes with demand in the market.",
  liquidity: "USDC lenders have put in this market that nobody has borrowed yet.",
  limit: "The most you can borrow right now: the lowest of Equora's cap, the market's free USDC and the pilot limit.",
};
