import "server-only";
import path from "node:path";
import { Asset } from "@stellar/stellar-sdk";
import { cctp } from "../../../packages/config/src/index";
import { CreditError, createCredit, signerKey } from "../../../packages/credit/src/index";
import { createCreditService, type CreditService } from "../../../packages/credit/src/service";
import { createCreditStore } from "../../../packages/credit/src/store";
import { json } from "./server";

/** The audited credit-account Wasm already uploaded to testnet (see evidence/testnet-credit-account.json). */
const TESTNET_WASM = "49842bd149e2f610e09daaaa159489563f7a370cd5808068a4b8657cd76a5067";

export const creditEnv = process.env.CREDIT_ENV === "mainnet" ? "mainnet" : "testnet";
const net = cctp[creditEnv].stellar;

const globals = globalThis as { equoraCredit?: Promise<CreditService> };
export function credit() {
  if (process.env.EQUORA_ACCOUNTS_ENABLED === "false") throw new CreditError("ACCOUNTS_DISABLED", "Credit accounts are switched off.");
  if (!process.env.DATABASE_URL) throw new CreditError("ACCOUNTS_UNAVAILABLE", "Credit accounts need DATABASE_URL.");
  const wasmHash = creditEnv === "mainnet" ? process.env.CREDIT_MAINNET_WASM_HASH : TESTNET_WASM;
  if (!wasmHash || !/^[0-9a-f]{64}$/.test(wasmHash)) throw new CreditError("ACCOUNTS_UNAVAILABLE", "No credit-account code is deployed for this network.");
  return (globals.equoraCredit ??= (async () => {
    const store = createCreditStore(process.env.DATABASE_URL!, path.join(process.cwd(), "../../packages/credit/src/schema.sql"));
    await store.migrate();
    const rpcUrl = (creditEnv === "mainnet" ? process.env.STELLAR_RPC_URL : process.env.STELLAR_TESTNET_RPC_URL) || net.rpc;
    return createCreditService({
      credit: createCredit({
        name: creditEnv, rpcUrl, passphrase: net.passphrase, usdcIssuer: net.usdcIssuer,
        usdc: new Asset("USDC", net.usdcIssuer).contractId(net.passphrase), wasmHash,
      }),
      store, env: creditEnv,
      key: () => signerKey(process.env),
      // Read at call time so a switch flip takes effect without a restart.
      flags: {
        get mainnetWrites() { return process.env.MAINNET_WRITE_ENABLED === "true"; },
        get delegatePayments() { return process.env.AGENT_DELEGATE_PAYMENTS_ENABLED === "true"; },
      },
    });
  })().catch((e) => { globals.equoraCredit = undefined; throw e; }));
}

export const creditNet = { env: creditEnv, passphrase: net.passphrase, rpc: net.rpc };

/** Contract and policy refusals are answers, not outages: 422 with the stable code. */
export function creditError(e: unknown) {
  if (e instanceof CreditError) {
    const status = e.code === "NOT_FOUND" ? 404 : /DISABLED|UNAVAILABLE/.test(e.code) ? 503 : 422;
    return json({ error: e.message, code: e.code }, status);
  }
  return null;
}
