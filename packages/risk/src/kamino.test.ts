import { describe, expect, it } from "vitest";
import { kaminoBorrowBlockers, kaminoMaxBorrow, kaminoWithdrawBlockers, type KaminoPolicyInput } from "./kamino";

const base: KaminoPolicyInput = { collateralUsd: "100", debtAdjustedUsd: "10", protocolLtvPct: 73, policyLtv: "0.35", capLeftRaw: 25_000_000n, hasUnsupported: false };

describe("Kamino policy", () => {
  it("allows a borrow inside every cap", () => {
    expect(kaminoBorrowBlockers(base, 20_000_000n)).toEqual([]); // 30% after
  });
  it("blocks past Equora's 35% cap, Kamino's own LTV and the pilot cap", () => {
    expect(kaminoBorrowBlockers(base, 25_000_001n)).toEqual(expect.arrayContaining(["exceeds Equora's LTV cap", "exceeds the pilot loan cap"]));
    expect(kaminoBorrowBlockers({ ...base, protocolLtvPct: 30 }, 21_000_000n)).toContain("exceeds Kamino's maximum LTV for this collateral");
  });
  it("refuses new risk on a loan holding untracked assets, or with no collateral", () => {
    expect(kaminoBorrowBlockers({ ...base, hasUnsupported: true }, 1n)).toContain("this Kamino loan holds assets Equora does not track");
    expect(kaminoBorrowBlockers({ ...base, collateralUsd: "0" }, 1n)).toContain("no collateral supplied");
    expect(kaminoMaxBorrow({ ...base, hasUnsupported: true })).toBe(0n);
  });
  it("quotes the largest borrow that passes, rounded down", () => {
    const max = kaminoMaxBorrow(base);
    expect(max).toBe(25_000_000n); // 35% of 100 = 35, minus 10 = 25 USD; pilot cap also 25
    expect(kaminoBorrowBlockers(base, max)).toEqual([]);
    expect(kaminoMaxBorrow({ ...base, capLeftRaw: 5_000_000n })).toBe(5_000_000n);
    expect(kaminoMaxBorrow({ ...base, debtAdjustedUsd: "40" })).toBe(0n);
    expect(kaminoMaxBorrow({ ...base, collateralUsd: "33.3333339" , debtAdjustedUsd: "0", capLeftRaw: 10n ** 12n })).toBe(11_666_666n);
  });
  it("lets collateral leave only while the loan stays inside the cap", () => {
    expect(kaminoWithdrawBlockers(base, "50")).toEqual([]);          // 10 / 50 = 20%
    expect(kaminoWithdrawBlockers(base, "80")).toEqual(["would exceed Equora's LTV cap"]); // 10 / 20 = 50%
    expect(kaminoWithdrawBlockers(base, "100")).toEqual(["repay the loan before withdrawing all collateral"]);
    expect(kaminoWithdrawBlockers({ ...base, debtAdjustedUsd: "0" }, "100")).toEqual([]);
  });
});
