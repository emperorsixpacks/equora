import { describe, expect, it } from "vitest";
import { ltvBps, repayToCap, roomBps, xoxnoAlerts, xoxnoStress, type XoxnoPosition } from "./xoxno";

const WAD = 10n ** 18n;
const usd = (x: number) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;
/** Like the testnet run: ~$11.43 of XLM, 4 USDC debt, LT 75.12%. */
const pos = (over: Partial<XoxnoPosition> = {}): XoxnoPosition => {
  const p = { id: "407", collateralXlm: 988_840_874n, debtUsdc: 40_000_000n, collateralUsdWad: usd(11.43), debtUsdWad: usd(4), liquidatable: false, ...over };
  return { healthWad: p.debtUsdWad === 0n ? null : (p.collateralUsdWad * 7512n * WAD) / (10_000n * p.debtUsdWad), ...p, ...over } as XoxnoPosition;
};
const ctx = { liquidationBps: 7512n, appLtvBps: 3500n, priceOk: true, walletUsdc: 100_000_000n };
const codes = (p: XoxnoPosition, c: { liquidationBps: bigint; appLtvBps: bigint; priceOk: boolean; walletUsdc: bigint | null } = ctx) => xoxnoAlerts(p, c).map((a) => a.code);

describe("xoxno risk", () => {
  it("a healthy loan under the cap only reports its price buffer", () => {
    expect(codes(pos())).toEqual(["price-buffer"]);
    expect(ltvBps(pos())).toBe(3499n);
  });
  it("room to fall is 1 - 1/health, rounded down", () => {
    const r = roomBps(pos({ healthWad: 2n * WAD }))!;
    expect(r).toBe(5000n);
    expect(roomBps(pos({ healthWad: WAD }))).toBe(0n);
  });
  it("over Equora's cap says how much to repay, rounded up", () => {
    const p = pos({ debtUsdWad: usd(5), debtUsdc: 50_000_000n });
    expect(codes(p)).toContain("over-cap");
    // 5 - 11.43 * 0.35 = 0.9995 USD → 0.9995 USDC at $1.
    expect(repayToCap(p, ctx)).toBe(9_995_000n);
  });
  it("close to and past liquidation are danger, each with a repayment", () => {
    expect(codes(pos({ healthWad: (11n * WAD) / 10n }))[0]).toBe("near-liquidation");
    expect(codes(pos({ liquidatable: true, healthWad: (9n * WAD) / 10n }))[0]).toBe("liquidatable");
    expect(xoxnoAlerts(pos({ liquidatable: true }), ctx)[0]!.severity).toBe("danger");
  });
  it("a stale price warns but never invents a figure", () => {
    expect(codes(pos(), { ...ctx, priceOk: false })[0]).toBe("stale");
  });
  it("no debt: idle collateral, nothing to repay", () => {
    expect(codes(pos({ debtUsdc: 0n, debtUsdWad: 0n }))).toEqual(["idle-collateral"]);
  });
  it("a wallet too small to close the loan is said plainly; an unread wallet is not treated as zero", () => {
    expect(codes(pos(), { ...ctx, walletUsdc: 10_000_000n })).toContain("repay-shortfall");
    expect(codes(pos(), { ...ctx, walletUsdc: null })).not.toContain("repay-shortfall");
  });
  it("stress: health scales with the price; repayment to survive appears once it would liquidate", () => {
    const [ten, fifty, sixty] = xoxnoStress(pos(), ctx, [1000n, 5000n, 6000n]);
    expect(Number(ten!.healthWad! / 10n ** 14n) / 1e4).toBeCloseTo(1.932, 2);
    // 11.43 * 0.5 * 0.7512 = 4.293 of limit against 4 of debt: still clear.
    expect(fifty!.liquidatable).toBe(false);
    expect(fifty!.repayToSurvive).toBe(0n);
    // 11.43 * 0.4 * 0.7512 = 3.4344864: repaying 0.5655136 USDC keeps it clear.
    expect(sixty!.liquidatable).toBe(true);
    expect(sixty!.repayToSurvive).toBe(5_655_136n);
  });
});
