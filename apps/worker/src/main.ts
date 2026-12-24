import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createChains } from "../../../packages/bridge/src/chains";
import { createStore } from "../../../packages/db/src/index";
import { tick } from "./run";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
const env = process.env.BRIDGE_ENV === "mainnet" ? "mainnet" : "testnet";
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
const { RELAYER_EVM_KEY: evmKey, RELAYER_STELLAR_SECRET: stellarSecret } = process.env;
const relayer = evmKey && stellarSecret ? { evmKey: evmKey as `0x${string}`, stellarSecret } : undefined;
const chains = createChains(env, {
  baseRpc: env === "mainnet" ? process.env.BASE_RPC_URL : process.env.BASE_SEPOLIA_RPC_URL,
  stellarRpc: env === "mainnet" ? process.env.STELLAR_RPC_URL : process.env.STELLAR_TESTNET_RPC_URL,
  solanaRpc: env === "mainnet" ? process.env.SOLANA_RPC_URL : process.env.SOLANA_DEVNET_RPC_URL,
  relayer,
});
const store = createStore(process.env.DATABASE_URL);
await store.migrate();

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (stopping = true));
console.log(`worker: ${env}, ${relayer ? "sponsoring mints" : "owners submit their own mints"}`);
while (!stopping) {
  try {
    if (await tick(store, env, chains.ports, chains.route)) continue;
  } catch (e) { console.error("worker:", (e as Error).message); }
  await new Promise((r) => setTimeout(r, 2000));
}
await store.close();
