import { address, handle, json, routeOf, units } from "../../../lib/server";

export const GET = (req: Request) => handle(async () => {
  const q = new URL(req.url).searchParams;
  const { route, adapter } = routeOf(q.get("route"));
  return json(await adapter.quoteBorrow(address(q.get("owner")), units(q.get("collateral") || "0", route.collateral.decimals), units(q.get("amount"), 6)));
});
