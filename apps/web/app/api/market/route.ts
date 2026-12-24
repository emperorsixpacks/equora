import { handle, json, policy, routeInfo, routeOf } from "../../../lib/server";

export const dynamic = "force-dynamic";
export const GET = (req: Request) => handle(async () => {
  const { route, adapter } = routeOf(new URL(req.url).searchParams.get("route"));
  return json({ ...(await adapter.getMarket()), policyLtv: policy.policyLtv, loanCap: policy.loanCap, marketId: route.marketId, morpho: route.morpho, route: routeInfo(route) });
});
