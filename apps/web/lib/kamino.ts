import "server-only";
import { createSolanaRpc } from "@solana/kit";
import { kaminoRoutes } from "../../../packages/config/src/markets";
import { createKaminoReader } from "../../../packages/lending/src/kamino";
import { createKaminoTxBuilder, createPreparedStore } from "../../../packages/lending/src/kamino-tx";

const globals = globalThis as { equoraKamino?: ReturnType<typeof createKaminoReader>; equoraKaminoTx?: ReturnType<typeof createKaminoTxBuilder> };
export const solanaRpc = createSolanaRpc(process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com");
/** One reader per server process: it caches the loaded market for 30 seconds. */
export const kamino = (globals.equoraKamino ??= createKaminoReader({ rpc: solanaRpc, routes: kaminoRoutes }));
/** Builds unsigned, simulated transactions from the same cached market. The server never signs them. */
export const kaminoTx = (globals.equoraKaminoTx ??= createKaminoTxBuilder({ rpc: solanaRpc, loadMarket: kamino.market }));

/** Messages this server prepared and simulated: the relay broadcasts only these, for the same owner. */
export const prepared = ((globalThis as { equoraPrepared?: ReturnType<typeof createPreparedStore> }).equoraPrepared ??= createPreparedStore());
