import { cookies } from "next/headers";
import { canExit, canIncreaseRisk } from "../../../../../packages/config/src/markets";
import { writeGate } from "../../../lib/auth";
import { pilotCapLeft } from "../../../lib/pilot";
import { auth, BadRequest, handle, json, routeOf, sameOrigin, SESSION_COOKIE, units } from "../../../lib/server";

/**
 * Returns unsigned calls for the signed-in wallet only. The server never signs or submits.
 * Supply and borrow need an ENABLED_WRITE route and the mainnet gate. Repay and withdraw only
 * touch the owner's own position, so the kill switch never traps a borrower (plan V2 §10).
 */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session) return json({ error: "Verify your wallets first." }, 401);

  const { action, amount, route: routeId } = await req.json();
  const { route, adapter } = routeOf(routeId);
  const increasesRisk = action === "supply" || action === "borrow";
  if (increasesRisk) {
    if (!canIncreaseRisk(route)) return json({ error: route.note ?? "This market is read only." }, 403);
    const blocked = writeGate(session.base, process.env);
    if (blocked) return json({ error: blocked }, 403);
    // The adapter counts every Morpho route; this adds the linked Solana wallet's Kamino debt to the same cap.
    if (action === "borrow" && session.solana && units(amount, 6) > await pilotCapLeft(session))
      return json({ error: "exceeds the pilot loan cap across Base and Solana" }, 403);
  } else if (!canExit(route)) return json({ error: "This market is not supported." }, 403);

  const owner = session.base;
  const d = route.collateral.decimals;
  const prepare = {
    supply: () => adapter.prepareSupply(owner, units(amount, d)),
    borrow: () => adapter.prepareBorrow(owner, units(amount, 6)),
    repayPartial: () => adapter.prepareRepay(owner, "partial", units(amount, 6)),
    repayFull: () => adapter.prepareRepay(owner, "full"),
    withdraw: () => adapter.prepareWithdraw(owner, units(amount, d)),
  }[action as string];
  if (!prepare) throw new BadRequest("unknown action");
  return json({ calls: await prepare().catch((e) => { throw new BadRequest(e.message.split("\n")[0]); }) });
});
