import "server-only";
import { XoxnoError, type Xoxno } from "../../../packages/lending/src/xoxno";
import { xoxnoFromEnv } from "../../../packages/credit/src/setup";
import { creditEnv } from "./credit";
import { json } from "./server";

/**
 * XOXNO runs on the same Stellar network as the credit accounts (see packages/credit/src/setup.ts).
 * Equora caps debt at 35% of collateral value; on mainnet the pilot also caps new borrowing at
 * 25 USDC in total and only the pilot wallet may open debt.
 */
const globals = globalThis as { equoraXoxno?: Xoxno };
export const xoxno = () => (globals.equoraXoxno ??= xoxnoFromEnv(process.env));

/** Opening debt (supply or borrow) on mainnet needs the write switch and the pilot wallet. Repay and withdraw never do. */
export function debtGate(owner: string) {
  if (creditEnv !== "mainnet") return null;
  if (process.env.MAINNET_WRITE_ENABLED !== "true") return "Mainnet borrowing is switched off on this deployment.";
  if (!process.env.PILOT_STELLAR_ADDRESS || owner !== process.env.PILOT_STELLAR_ADDRESS) return "Mainnet borrowing is limited to the pilot wallet.";
  return null;
}

export function xoxnoError(e: unknown) {
  if (e instanceof XoxnoError) return json({ error: e.message, code: e.code }, e.code === "READ_FAILED" ? 503 : 422);
  return null;
}
