import { adapter, baseMarket, handle, json, policy } from "../../../lib/server";

export const dynamic = "force-dynamic";
export const GET = () => handle(async () => json({
  ...(await adapter.getMarket()), policyLtv: policy.policyLtv, loanCap: policy.loanCap,
  marketId: baseMarket.marketId, morpho: baseMarket.morpho,
}));
