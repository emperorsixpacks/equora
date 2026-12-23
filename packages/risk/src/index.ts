/** Deterministic position maths (plan §4.3). Integers only; rounding always against the borrower. */
export const WAD = 10n ** 18n;
export const ORACLE_SCALE = 10n ** 36n;

const min = (...xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a));
const floorZero = (x: bigint) => (x > 0n ? x : 0n);
const divUp = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Collateral value in loan-asset base units. */
export const collateralValue = (collateral: bigint, price: bigint) => (collateral * price) / ORACLE_SCALE;

export function assess(collateral: bigint, debt: bigint, price: bigint, lltv: bigint, policyLtv: bigint) {
  if (price <= 0n) throw new Error("invalid oracle price");
  const value = collateralValue(collateral, price);
  const maxDebt = (value * lltv) / WAD;
  return {
    value,
    ltv: value > 0n ? divUp(debt * WAD, value) : debt > 0n ? null : 0n,
    healthFactor: debt > 0n ? (maxDebt * WAD) / debt : null,
    liquidatable: debt > maxDebt,
    onchainHeadroom: floorZero(maxDebt - debt),
    policyHeadroom: floorZero((value * min(policyLtv, lltv)) / WAD - debt),
  };
}

export const quoteableBorrow = (
  r: { onchainHeadroom: bigint; policyHeadroom: bigint },
  liquidity: bigint,
  pilotCap: bigint,
  requested: bigint,
) => floorZero(min(r.onchainHeadroom, r.policyHeadroom, liquidity, pilotCap, requested));
