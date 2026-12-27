/**
 * Builds the credit service and XOXNO adapter from environment variables, so the web app and the
 * worker run the same configuration. Secrets stay in the environment; nothing here logs them.
 */
import { Asset } from "@stellar/stellar-sdk";
import { createPublicClient, http, type Address, type PublicClient } from "viem";
import { base } from "viem/chains";
import { cctp } from "../../config/src/index";
import { defaultRouteId, morphoMarketConfig, morphoRoute } from "../../config/src/markets";
import { createStore } from "../../db/src/index";
import { createMorphoAdapter, pilotPolicy } from "../../lending/src/morpho";
import { alerts } from "../../risk/src/alerts";
import { createXoxno } from "../../lending/src/xoxno";
import { CreditError, createCredit, signerKey } from "./index";
import { createCreditService } from "./service";
import { createCreditStore, type CreditEnv } from "./store";

/** The credit-account Wasm (with grant action flags) uploaded to testnet; see evidence/testnet-intents.json. */
export const TESTNET_WASM = "3d971fb857df296d754b72f1389c034745a5b561ae76cf818154dc78d5fe4ec9";
/** Equora's cap on XOXNO debt / collateral value. */
export const XOXNO_APP_LTV_BPS = 3500n;

type Env = Record<string, string | undefined>;
export const creditEnvOf = (env: Env): CreditEnv => (env.CREDIT_ENV === "mainnet" ? "mainnet" : "testnet");
const stellarRpc = (env: Env, net: CreditEnv) => (net === "mainnet" ? env.STELLAR_RPC_URL : env.STELLAR_TESTNET_RPC_URL) || cctp[net].stellar.rpc;

export async function creditServiceFromEnv(env: Env, schemaPath?: string) {
  if (env.EQUORA_ACCOUNTS_ENABLED === "false") throw new CreditError("ACCOUNTS_DISABLED", "Credit accounts are switched off.");
  if (!env.DATABASE_URL) throw new CreditError("ACCOUNTS_UNAVAILABLE", "Credit accounts need DATABASE_URL.");
  const name = creditEnvOf(env);
  const net = cctp[name].stellar;
  const wasmHash = name === "mainnet" ? env.CREDIT_MAINNET_WASM_HASH : TESTNET_WASM;
  if (!wasmHash || !/^[0-9a-f]{64}$/.test(wasmHash)) throw new CreditError("ACCOUNTS_UNAVAILABLE", "No credit-account code is deployed for this network.");
  const store = createCreditStore(env.DATABASE_URL, schemaPath);
  await store.migrate();
  return createCreditService({
    credit: createCredit({
      name, rpcUrl: stellarRpc(env, name), passphrase: net.passphrase, usdcIssuer: net.usdcIssuer,
      usdc: new Asset("USDC", net.usdcIssuer).contractId(net.passphrase), wasmHash,
    }),
    store, env: name,
    key: () => signerKey(env),
    // Read at call time so a switch flip takes effect without a restart.
    flags: {
      get mainnetWrites() { return env.MAINNET_WRITE_ENABLED === "true"; },
      get delegatePayments() { return env.AGENT_DELEGATE_PAYMENTS_ENABLED === "true"; },
    },
  });
}

/** XOXNO on the credit accounts' own network, so a loan lands as USDC the account can hold. */
export function xoxnoFromEnv(env: Env) {
  const name = creditEnvOf(env);
  return createXoxno({
    network: name, rpcUrl: stellarRpc(env, name), usdcIssuer: cctp[name].stellar.usdcIssuer,
    policy: { appLtvBps: XOXNO_APP_LTV_BPS, pilotCap: name === "mainnet" ? 250_000_000n : null },
  });
}

/** The owner's Base Morpho loan as rule-based alerts, read from Base (default route), for the monitor. */
export function morphoRiskFromEnv(env: Env) {
  const client = createPublicClient({ chain: base, transport: http(env.BASE_RPC_URL || undefined, { retryCount: 4, retryDelay: 800 }) });
  const route = morphoRoute(defaultRouteId);
  const adapter = createMorphoAdapter({ client: client as PublicClient, market: morphoMarketConfig(route), lagBlocks: 2n });
  return async (owner: string) => {
    const p = await adapter.getPosition(owner as Address);
    return {
      label: `Base mainnet, Morpho ${route.collateral.symbol}/USDC market`,
      alerts: alerts({ collateral: p.collateral, debt: p.debt, loanBalance: p.loanBalance, price: p.market.price, stale: p.market.stale, lltv: p.market.lltv, policyLtv: pilotPolicy.policyLtv }),
    };
  };
}

/** The owner's CCTP transfers on BRIDGE_ENV, as the bridge worker records them. */
export function transfersFromEnv(env: Env) {
  if (!env.DATABASE_URL) throw new Error("Transfer tracking needs DATABASE_URL.");
  const bridgeEnv = env.BRIDGE_ENV === "mainnet" ? "mainnet" : "testnet";
  const store = createStore(env.DATABASE_URL);
  return {
    list: async (o: { stellar: string; base: string }) => (await store.list(bridgeEnv, o.base, o.stellar)).map((t) => ({
      id: t.id, direction: t.direction, state: t.state, error: t.error, updatedAt: t.updatedAt ?? new Date(), amount: t.amount,
    })),
    close: () => store.close(),
  };
}
