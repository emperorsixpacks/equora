import "server-only";
import { cookies } from "next/headers";
import path from "node:path";
import { createChains } from "../../../packages/bridge/src/chains";
import { createStore, type Store } from "../../../packages/db/src/index";
import { auth, SESSION_COOKIE } from "./server";

export const bridgeEnv = process.env.BRIDGE_ENV === "mainnet" ? "mainnet" : "testnet";
export const chains = createChains(bridgeEnv, {
  baseRpc: bridgeEnv === "mainnet" ? process.env.BASE_RPC_URL : process.env.BASE_SEPOLIA_RPC_URL,
  stellarRpc: bridgeEnv === "mainnet" ? process.env.STELLAR_RPC_URL : process.env.STELLAR_TESTNET_RPC_URL,
  solanaRpc: bridgeEnv === "mainnet" ? process.env.SOLANA_RPC_URL : process.env.SOLANA_DEVNET_RPC_URL,
});

const globals = globalThis as { equoraStore?: Promise<Store> };
export function store() {
  if (!process.env.DATABASE_URL) throw new Error("Transfer tracking needs DATABASE_URL.");
  return (globals.equoraStore ??= (async () => {
    // Next runs from apps/web and rewrites import.meta.url, so resolve the schema from the app directory.
    const s = createStore(process.env.DATABASE_URL!, path.join(process.cwd(), "../../packages/db/src/schema.sql"));
    await s.migrate();
    return s;
  })().catch((e) => { globals.equoraStore = undefined; throw e; }));
}

export const session = async () => auth.session((await cookies()).get(SESSION_COOKIE)?.value);
