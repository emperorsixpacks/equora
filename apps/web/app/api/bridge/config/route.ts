import { bridgeEnv, chains } from "../../../../lib/bridge";
import { handle, json } from "../../../../lib/server";

export const dynamic = "force-dynamic";
export const GET = () => handle(async () => json({
  env: bridgeEnv, baseChainId: chains.chain.id, solanaChain: bridgeEnv === "mainnet" ? "solana:mainnet" : "solana:devnet", stellarRpcUrl: chains.stellarRpcUrl, passphrase: chains.passphrase,
}));
