import { describe, expect, it } from "vitest";
import { assess, ORACLE_SCALE, WAD } from "./index";
import { after, BPS, liquidationPrice, maxWithdraw, pricePerToken, stress, summarise } from "./scenario";

const lltv = (77n * WAD) / 100n;
const cap = (35n * WAD) / 100n;
const token = 10n ** 18n;
// 735 USDC per deSPXA, in Morpho oracle units.
const price = (735n * 10n ** 6n * ORACLE_SCALE) / token;

describe("liquidationPrice", () => {
  it("is the price where the position tips over", () => {
    const debt = 200n * 10n ** 6n;
    const liq = liquidationPrice(token, debt, lltv)!;
    expect(assess(token, debt, liq - 1n, lltv, cap).liquidatable).toBe(true);
    expect(assess(token, debt, (liq * 10_001n) / 10_000n, lltv, cap).liquidatable).toBe(false);
    expect(pricePerToken(liq, true)).toBe(259_740_260n); // 200 / 0.77, rounded up
    expect(pricePerToken(price)).toBe(735_000_000n);
  });
  it("is null with no debt or no collateral", () => {
    expect(liquidationPrice(token, 0n, lltv)).toBeNull();
    expect(liquidationPrice(0n, 1n, lltv)).toBeNull();
  });
});

describe("summarise", () => {
  it("room to fall matches 1 - ltv/lltv", () => {
    const s = summarise(token, 200n * 10n ** 6n, price, lltv, cap);
    // ltv 27.21%, so about 64.66% room
    expect(s.roomBps).toBe(6466n);
    expect(s.liquidatable).toBe(false);
  });
  it("has no room figure without debt, and zero room when liquidatable", () => {
    expect(summarise(token, 0n, price, lltv, cap).roomBps).toBeNull();
    expect(summarise(token, 700n * 10n ** 6n, price, lltv, cap).roomBps).toBe(0n);
  });
});

describe("after", () => {
  const c = token, d = 100n * 10n ** 6n;
  it("applies each action", () => {
    expect(after(c, d, { action: "supply", amount: token })).toEqual({ collateral: 2n * token, debt: d });
    expect(after(c, d, { action: "borrow", amount: d })).toEqual({ collateral: c, debt: 2n * d });
    expect(after(c, d, { action: "repayPartial", amount: 5n * d })).toEqual({ collateral: c, debt: 0n });
    expect(after(c, d, { action: "repayFull", amount: 0n })).toEqual({ collateral: c, debt: 0n });
    expect(after(c, d, { action: "withdraw", amount: 2n * token })).toEqual({ collateral: 0n, debt: d });
  });
});

describe("stress", () => {
  const debt = 200n * 10n ** 6n;
  it("stays safe inside the room", () => {
    const s = stress(token, debt, price, lltv, cap, 3000n);
    expect(s.liquidatable).toBe(false);
    expect(s.repayToSurvive).toBe(0n);
  });
  it("names the repayment that survives a larger fall", () => {
    const s = stress(token, debt, price, lltv, cap, 7000n);
    expect(s.liquidatable).toBe(true);
    const left = debt - s.repayToSurvive;
    expect(assess(token, left, s.price, lltv, cap).liquidatable).toBe(false);
  });
  it("refuses a 100% fall", () => {
    expect(() => stress(token, debt, price, lltv, cap, BPS)).toThrow();
  });
});

describe("maxWithdraw", () => {
  it("leaves the loan at or just under the cap", () => {
    const debt = 100n * 10n ** 6n;
    const out = maxWithdraw(token, debt, price, cap);
    const left = summarise(token - out, debt, price, lltv, cap);
    expect(left.ltv! <= cap).toBe(true);
    expect(summarise(token - out - 10n ** 12n, debt, price, lltv, cap).ltv! > cap).toBe(true);
  });
  it("is everything with no debt and nothing when already over the cap", () => {
    expect(maxWithdraw(token, 0n, price, cap)).toBe(token);
    expect(maxWithdraw(token, 300n * 10n ** 6n, price, cap)).toBe(0n);
  });
});

describe("pricePerToken decimals", () => {
  it("prices an 8-decimal token per whole token", () => {
    // AAPLc oracle price at block 74480770: 342.315205 USDC per token.
    expect(pricePerToken(3423152051900000000000000000000000000n, false, 8)).toBe(342_315_205n);
    expect(pricePerToken(3423152051900000000000000000000000001n, true, 8)).toBe(342_315_206n);
  });
});
