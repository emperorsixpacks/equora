import Decimal from "decimal.js";
import { cookies } from "next/headers";
import { canExit, canIncreaseRisk, kaminoRoute, type KaminoRoute } from "../../../../../../packages/config/src/markets";
import { pilotPolicy } from "../../../../../../packages/lending/src/morpho";
import { kaminoBorrowBlockers, kaminoWithdrawBlockers, type KaminoPolicyInput } from "../../../../../../packages/risk/src/kamino";
import { solanaWriteGate } from "../../../../lib/auth";
import { kamino, kaminoTx, prepared } from "../../../../lib/kamino";
import { pilotCapLeft } from "../../../../lib/pilot";
import { auth, BadRequest, handle, json, sameOrigin, SESSION_COOKIE, units } from "../../../../lib/server";

export const dynamic = "force-dynamic";
const WAD = new Decimal("1e18");

/**
 * One unsigned, simulated Kamino transaction for the session's own linked Solana wallet (plan V2-05).
 * Deposit and borrow need an ENABLED_WRITE route, the mainnet switch, the pilot wallet, healthy reads and
 * Equora's limits. Repay is never gated beyond ownership, and withdraw only by the LTV cap, so the
 * kill switch can never trap a borrower. The wallet signs; the server never does.
 */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session?.solana) return json({ error: "Link a Solana wallet first." }, 401);
  const owner = session.solana;

  const body = await req.json().catch(() => ({}));
  let route: KaminoRoute;
  try { route = kaminoRoute(String(body.route)); } catch { throw new BadRequest("unknown market"); }
  const action = body.action as string;
  if (!["deposit", "borrow", "repay", "withdraw"].includes(action)) throw new BadRequest("unknown action");
  const amount = action === "repay" && body.amount === "all" ? "all" as const
    : units(body.amount, action === "deposit" || action === "withdraw" ? route.collateral.decimals : 6);

  const increasesRisk = action === "deposit" || action === "borrow";
  if (increasesRisk) {
    if (!canIncreaseRisk(route)) return json({ error: route.note ?? `${route.collateral.symbol} on Kamino is read only for now.` }, 403);
    const blocked = solanaWriteGate(owner, process.env);
    if (blocked) return json({ error: blocked }, 403);
  } else if (!canExit(route)) return json({ error: "This market is not supported." }, 403);

  if (action !== "repay") {
    const [snapshots, position] = await Promise.all([kamino.snapshots(), kamino.getPosition(owner)]);
    const snap = snapshots.find((s) => s.routeId === route.routeId);
    if (!snap) throw new Error("no reading for this market");
    const policy: KaminoPolicyInput = {
      collateralUsd: position.collateralUsd, debtAdjustedUsd: position.debtAdjustedUsd,
      protocolLtvPct: snap.collateral.ltvPct, policyLtv: new Decimal(pilotPolicy.policyLtv.toString()).div(WAD).toString(),
      capLeftRaw: action === "borrow" ? await pilotCapLeft(session) : 0n, hasUnsupported: position.hasUnsupported,
    };
    const raw = amount as bigint;
    const blockers =
      action === "withdraw" ? kaminoWithdrawBlockers(policy, new Decimal(raw.toString()).div(10 ** route.collateral.decimals).mul(snap.collateral.price).toString())
      : [
          ...snap.blockers,
          ...(position.hasUnsupported ? ["this Kamino loan holds assets Equora does not track"] : []),
          ...(action === "deposit" && raw > snap.collateral.depositRoom ? ["the reserve's deposit cap is nearly full"] : []),
          ...(action === "borrow" ? kaminoBorrowBlockers(policy, raw) : []),
        ];
    if (blockers.length) return json({ error: [...new Set(blockers)].join("; ") }, 409);
  }

  const tx = await kaminoTx.build(route, owner, action as "deposit" | "borrow" | "repay" | "withdraw", amount)
    .catch((e: Error) => { throw new BadRequest(e.message.split("\n")[0]!); });
  prepared.remember(tx.transaction, owner);
  return json(tx);
});
