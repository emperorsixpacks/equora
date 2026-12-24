import { isAddress } from "viem";
import { morphoRoutes } from "../../../../../packages/config/src/markets";
import { handle, json, routeInfo, routeOf } from "../../../lib/server";

export const dynamic = "force-dynamic";
/** Every route in the registry, with a fresh snapshot, and the owner's position on each when given. */
export const GET = (req: Request) => handle(async () => {
  const owner = new URL(req.url).searchParams.get("owner");
  return json(await Promise.all(morphoRoutes.map(async (r) => {
    const { adapter } = routeOf(r.routeId);
    try {
      if (owner && isAddress(owner)) {
        const p = await adapter.getPosition(owner);
        return { route: routeInfo(r), market: p.market, position: { collateral: p.collateral, debt: p.debt, collateralBalance: p.collateralBalance } };
      }
      return { route: routeInfo(r), market: await adapter.getMarket(), position: null };
    } catch (e) {
      console.error(`market ${r.collateral.symbol}:`, (e as Error).message.split("\n")[0]);
      return { route: routeInfo(r), market: null, position: null, error: (e as Error).message.split("\n")[0] };
    }
  })));
});
