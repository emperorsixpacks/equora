import "server-only";
import { cctp } from "../../../packages/config/src/index";
import { XoxnoError, createXoxno, type Xoxno } from "../../../packages/lending/src/xoxno";
import { creditEnv } from "./credit";
import { json } from "./server";

/**
 * XOXNO runs on the same Stellar network as the credit accounts, so a loan lands as USDC the
 * account can hold. Equora caps debt at 35% of collateral value; on mainnet the pilot also caps
 * new borrowing at 25 USDC in total and only the pilot wallet may open debt.
 */
const net = cctp[creditEnv].stellar;
const globals = globalThis as { equoraXoxno?: Xoxno };
export function xoxno() {
  return (globals.equoraXoxno ??= createXoxno({
    network: creditEnv,
    rpcUrl: (creditEnv === "mainnet" ? process.env.STELLAR_RPC_URL : process.env.STELLAR_TESTNET_RPC_URL) || net.rpc,
    usdcIssuer: net.usdcIssuer,
    policy: { appLtvBps: 3500n, pilotCap: creditEnv === "mainnet" ? 250_000_000n : null },
  }));
}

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
