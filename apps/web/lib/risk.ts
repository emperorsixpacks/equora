import "server-only";
import { formatUnits, type Address } from "viem";
import { alerts } from "../../../packages/risk/src/alerts";
import type { Facts } from "./assistant";
import { policy, routeOf } from "./server";

export async function riskFor(owner: Address, routeId?: string | null) {
  const { route, adapter } = routeOf(routeId);
  const p = await adapter.getPosition(owner);
  const symbol = route.collateral.symbol;
  const warnings = alerts({
    collateral: p.collateral, debt: p.debt, loanBalance: p.loanBalance,
    price: p.market.price, stale: p.market.stale, lltv: p.market.lltv, policyLtv: policy.policyLtv,
  });
  const usdc = (x: bigint) => `${formatUnits(x, 6)} USDC`;
  const percent = (x: bigint) => `${Number(formatUnits(x, 16)).toFixed(2)}%`;
  const facts: Facts = {
    figures: {
      network: `Base mainnet, Morpho ${symbol}/USDC market`,
      collateralTracks: route.collateral.exposure,
      collateral: `${formatUnits(p.collateral, route.collateral.decimals)} ${symbol}`,
      collateralValue: p.value === null ? "unknown" : usdc(p.value),
      debt: usdc(p.debt),
      loanToValue: p.ltv === null ? "unknown" : percent(p.ltv),
      equoraCap: percent(policy.policyLtv),
      liquidationThreshold: percent(p.market.lltv),
      borrowApyVariable: `${(p.market.borrowApy * 100).toFixed(2)}%`,
      usdcInBaseWallet: usdc(p.loanBalance),
    },
    warnings: warnings.map(({ severity, title, detail }) => ({ severity, title, detail })),
  };
  return { warnings, facts };
}
