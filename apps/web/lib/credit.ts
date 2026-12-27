import "server-only";
import path from "node:path";
import { cctp } from "../../../packages/config/src/index";
import { CreditError } from "../../../packages/credit/src/index";
import type { CreditService } from "../../../packages/credit/src/service";
import { creditEnvOf, creditServiceFromEnv } from "../../../packages/credit/src/setup";
import { json } from "./server";

export const creditEnv = creditEnvOf(process.env);
const net = cctp[creditEnv].stellar;

const globals = globalThis as { equoraCredit?: Promise<CreditService> };
export function credit() {
  // Checked on every call, so switching accounts off takes effect without a restart.
  if (process.env.EQUORA_ACCOUNTS_ENABLED === "false") throw new CreditError("ACCOUNTS_DISABLED", "Credit accounts are switched off.");
  // Next runs from apps/web and rewrites import.meta.url, so resolve the schema from the app directory.
  return (globals.equoraCredit ??= creditServiceFromEnv(process.env, path.join(process.cwd(), "../../packages/credit/src/schema.sql"))
    .catch((e) => { globals.equoraCredit = undefined; throw e; }));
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
