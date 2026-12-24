import { encodeAbiParameters, keccak256 } from "viem";
import { describe, expect, it } from "vitest";
import { baseMarket } from "./index";
import { canExit, canIncreaseRisk, defaultRouteId, morphoRoute, morphoRoutes } from "./markets";

describe("route registry", () => {
  it("derives every market id from its own parameters", () => {
    for (const r of morphoRoutes) {
      const id = keccak256(encodeAbiParameters(
        [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
        [r.loanToken, r.collateralToken, r.oracle, r.irm, r.lltv],
      ));
      expect(id, r.collateral.symbol).toBe(r.marketId);
    }
  });

  it("has unique route ids, all lending native USDC on Base", () => {
    expect(new Set(morphoRoutes.map((r) => r.routeId)).size).toBe(morphoRoutes.length);
    for (const r of morphoRoutes) {
      expect(r.loanToken).toBe("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
      expect(r.routeId).toBe(`morpho:8453:${r.marketId}`);
    }
  });

  it("keeps the original deSPXA market as the default", () => {
    expect(morphoRoute(null).marketId).toBe(baseMarket.marketId);
    expect(defaultRouteId).toBe(`morpho:8453:${baseMarket.marketId}`);
    expect(() => morphoRoute("morpho:8453:0xdead")).toThrow(/unknown route/);
  });

  it("lets only fork-tested routes take on new risk, and lets every readable route exit", () => {
    const writable = morphoRoutes.filter(canIncreaseRisk).map((r) => r.collateral.symbol);
    expect(writable).toEqual(["deSPXA", "AAPLc"]);
    for (const r of morphoRoutes) expect(canExit(r)).toBe(true);
    expect(canExit({ ...morphoRoutes[0]!, state: "DISCOVERED" })).toBe(false);
    expect(canIncreaseRisk({ ...morphoRoutes[0]!, state: "SUSPENDED" })).toBe(false);
  });
});

describe("Kamino routes", () => {
  it("are read only, unique, and all borrow from the one native USDC reserve of the xStocks market", async () => {
    const { kaminoRoutes, kaminoRoute, SOLANA_USDC, XSTOCKS_MARKET, KLEND_PROGRAM } = await import("./markets");
    expect(kaminoRoutes).toHaveLength(9);
    expect(new Set(kaminoRoutes.map((r) => r.routeId)).size).toBe(9);
    expect(new Set(kaminoRoutes.map((r) => r.collateral.mint)).size).toBe(9);
    for (const r of kaminoRoutes) {
      expect(r.state).toBe("VERIFIED_READ");
      expect(r).toMatchObject({ program: KLEND_PROGRAM, lendingMarket: XSTOCKS_MARKET, usdcMint: SOLANA_USDC, usdcReserve: "97zoywd8mPZsGTg8q1wdD2Wgkdrs2tqusp1Qqcxbyj7E" });
      expect(r.routeId).toBe(`kamino:solana:${XSTOCKS_MARKET}:${r.collateral.reserve}:${r.usdcReserve}`);
      expect(kaminoRoute(r.routeId)).toBe(r);
    }
    // The prior seed was the Bitcoin market: it must never return.
    expect(JSON.stringify(kaminoRoutes, (_, v) => (typeof v === "bigint" ? v.toString() : v))).not.toMatch(/GMqmFygF5iSm5nkckYU6tieggFcR42SyjkkhK5rswFRs|9FRZvAsjDJ6WM8BJ2S45h9PoDCLAq8DNY9zZDX7MyGzT/);
    expect(kaminoRoutes.map((r) => r.collateral.symbol)).not.toContain("METAx");
  });
});
