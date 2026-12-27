import { describe, expect, it } from "vitest";
import { fromCctp, grossForNet, rank, shortfall, toCctp, type FundingRoute } from "./funding";

const U = 10_000_000n; // 1 USDC on Stellar

describe("shortfall", () => {
  it("is the gap above the protected floor", () => {
    // The plan's example: 7 USDC due, 3 spendable above a 1 USDC floor → 4 short.
    expect(shortfall(7n * U, 4n * U, 1n * U)).toBe(4n * U);
  });
  it("counts the whole amount when the balance is under the floor", () => expect(shortfall(2n * U, U / 2n, U)).toBe(2n * U));
  it("is zero when it fits", () => expect(shortfall(3n * U, 4n * U, U)).toBe(0n));
});

describe("decimals", () => {
  it("rounds 7-decimal Stellar amounts up to 6-decimal CCTP units and discloses the excess", () => {
    expect(toCctp(40_000_001n)).toEqual({ raw6: 4_000_001n, excess7: 9n });
    expect(toCctp(4n * U)).toEqual({ raw6: 4_000_000n, excess7: 0n });
    expect(fromCctp(4_000_001n)).toBe(40_000_010n);
  });
});

describe("grossForNet", () => {
  it("adds the bridge fee so the net amount still arrives", async () => {
    const fee = async (g: bigint) => (g * 13n + 99_999n) / 100_000n; // 1.3 bps, rounded up
    const { gross, fee: f } = await grossForNet(4_000_000n, fee);
    expect(gross - f).toBeGreaterThanOrEqual(4_000_000n);
    expect(gross - (await fee(gross - 1n)) - 1n).toBeLessThan(4_000_000n + 1n);
  });
  it("is exact with no fee", async () => expect(await grossForNet(5n, async () => 0n)).toEqual({ gross: 5n, fee: 0n }));
});

describe("rank", () => {
  const r = (id: string, settlement: FundingRoute["settlement"], blockers: string[] = [], fees = "0", interest30d: string | null = null): FundingRoute => ({
    id, label: id, settlement, network: "", netToAccount: 0n, gross: null, fees, borrowApy: null, interest30d, steps: [], risks: [], blockers, inApp: false, source: "", observedAt: "",
  });
  it("puts usable routes first, own funds before loans, native before bridged, then cost", () => {
    const out = rank([r("base", "CCTP", [], "0.01", "0.02"), r("sol", "CCTP", [], "0.01", "0.01"), r("xoxno", "NATIVE_STELLAR", ["not live"]), r("wallet", "WALLET", ["too little"]), r("xoxno2", "NATIVE_STELLAR")]);
    expect(out.map((x) => x.id)).toEqual(["xoxno2", "sol", "base", "wallet", "xoxno"]);
  });
});
