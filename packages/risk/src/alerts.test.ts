import { describe, expect, it } from "vitest";
import { alerts, type AlertInput } from "./alerts";
import { ORACLE_SCALE, WAD } from "./index";

const pct = (n: bigint) => (n * WAD) / 100n;
const price = (100n * 10n ** 6n * ORACLE_SCALE) / WAD; // 100 USDC per unit
const at = (debtUsdc: bigint, over: Partial<AlertInput> = {}) => alerts({
  collateral: WAD, debt: debtUsdc * 10n ** 6n, loanBalance: 10n ** 12n, price, stale: false, lltv: pct(77n), policyLtv: pct(35n), ...over,
});
const codes = (a: ReturnType<typeof alerts>) => a.map((x) => x.code);

describe("alerts", () => {
  it("is quiet without debt", () => expect(at(0n)).toEqual([]));
  it("escalates with loan to value", () => {
    expect(codes(at(20n))).toEqual(["price-buffer"]);
    expect(codes(at(40n))).toEqual(["over-cap", "price-buffer"]);
    expect(codes(at(70n))).toEqual(["near-liquidation", "price-buffer"]);
    expect(codes(at(80n))).toEqual(["liquidatable"]);
  });
  it("computes the repayment back to the cap", () => {
    expect(at(40n)[0]!.detail).toContain("Repay 5.00 USDC");
  });
  it("still reports without a price, and flags a repayment shortfall", () => {
    expect(codes(at(20n, { price: null, loanBalance: 0n }))).toEqual(["no-price", "repay-shortfall"]);
  });
});
