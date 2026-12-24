import "server-only";
import { createSolanaRpc } from "@solana/kit";
import { kaminoRoutes } from "../../../packages/config/src/markets";
import { createKaminoReader } from "../../../packages/lending/src/kamino";

const globals = globalThis as { equoraKamino?: ReturnType<typeof createKaminoReader> };
/** One reader per server process: it caches the loaded market for 30 seconds. */
export const kamino = (globals.equoraKamino ??= createKaminoReader({
  rpc: createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com"),
  routes: kaminoRoutes,
}));
