import { describe, expect, it } from "vitest";
import { ORACLE_SCALE, WAD, assess, quoteableBorrow } from "./index";

// 18-decimal collateral priced at 100 USDC (6 decimals).
const price = (100n * 10n ** 6n * ORACLE_SCALE) / WAD;
const pct = (n: bigint) => (n * WAD) / 100n;

describe("assess", () => {
  const r = assess(WAD, 20_000_000n, price, pct(77n), pct(35n));
  it("computes value, LTV and headroom", () => {
    expect(r.value).toBe(100_000_000n);
    expect(r.ltv).toBe(pct(20n));
    expect(r.healthFactor).toBe((77n * WAD) / 20n);
    expect(r.onchainHeadroom).toBe(57_000_000n);
    expect(r.policyHeadroom).toBe(15_000_000n);
  });
  it("takes the tightest limit", () => {
    expect(quoteableBorrow(r, 10_000_000n, 25_000_000n, 50_000_000n)).toBe(10_000_000n);
    expect(quoteableBorrow(r, 99_000_000n, 25_000_000n, 50_000_000n)).toBe(15_000_000n);
  });
  it("handles no debt, no collateral and bad price", () => {
    expect(assess(WAD, 0n, price, pct(77n), pct(35n)).healthFactor).toBeNull();
    expect(assess(0n, 1n, price, pct(77n), pct(35n))).toMatchObject({ ltv: null, liquidatable: true });
    expect(() => assess(WAD, 0n, 0n, pct(77n), pct(35n))).toThrow();
  });
});
