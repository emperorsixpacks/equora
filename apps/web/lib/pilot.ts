import "server-only";
import { kaminoRoutes } from "../../../packages/config/src/markets";
import { pilotPolicy } from "../../../packages/lending/src/morpho";
import type { Session } from "./auth";
import { kamino } from "./kamino";
import { morphoDebt } from "./server";

/** USDC (raw) the owner may still borrow on any route: one 25 USDC pilot cap across Morpho and Kamino. */
export async function pilotCapLeft(session: Session): Promise<bigint> {
  const usdcReserve = kaminoRoutes[0]!.usdcReserve;
  const [onBase, onSolana] = await Promise.all([
    morphoDebt(session.base),
    session.solana
      ? kamino.getPosition(session.solana).then((p) => p.borrows.filter((b) => b.reserve === usdcReserve).reduce((x, b) => x + b.amount, 0n))
      : 0n,
  ]);
  const left = pilotPolicy.loanCap - onBase - onSolana;
  return left > 0n ? left : 0n;
}
