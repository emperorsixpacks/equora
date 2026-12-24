import { kaminoRoutes } from "../../../../../packages/config/src/markets";
import { kamino } from "../../../lib/kamino";
import { handle, json } from "../../../lib/server";

export const dynamic = "force-dynamic";
/** Live Kamino xStocks routes on Solana. Transactions are prepared separately, in /api/kamino/prepare. */
export const GET = () => handle(async () => {
  const snaps = await kamino.snapshots();
  return json(kaminoRoutes.map((r) => ({
    route: { routeId: r.routeId, symbol: r.collateral.symbol, decimals: r.collateral.decimals, exposure: r.collateral.exposure, state: r.state, note: r.note ?? null, reserve: r.collateral.reserve, usdcReserve: r.usdcReserve, market: r.lendingMarket },
    snapshot: snaps.find((s) => s.routeId === r.routeId) ?? null,
  })));
});
