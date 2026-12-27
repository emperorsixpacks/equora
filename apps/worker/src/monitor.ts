/**
 * The risk monitor worker: every MONITOR_INTERVAL_SECS (default 60) it checks every owner on
 * CREDIT_ENV with a credit account or a wallet pair proven at sign-in (their Base loan and CCTP
 * transfers too), settles what can be settled safely and stores findings. It needs no
 * model and no owner keys, and it never borrows, repays, sells or retries a payment. Run it apart from
 * the bridge worker so neither can stall the other.
 *   pnpm monitor           keep running
 *   pnpm monitor --once    one pass, then exit
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createMonitor } from "../../../packages/credit/src/monitor";
import { XOXNO_APP_LTV_BPS, creditServiceFromEnv, morphoRiskFromEnv, transfersFromEnv, xoxnoFromEnv } from "../../../packages/credit/src/setup";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
const svc = await creditServiceFromEnv(process.env);
const transfers = transfersFromEnv(process.env);
const m = createMonitor({ svc, xoxno: xoxnoFromEnv(process.env), appLtvBps: XOXNO_APP_LTV_BPS, morpho: morphoRiskFromEnv(process.env), transfers: transfers.list });
const every = Math.max(15, Number(process.env.MONITOR_INTERVAL_SECS ?? 60)) * 1000;

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (stopping = true));
console.log(`monitor: ${svc.env}, every ${every / 1000}s`);
do {
  const t = Date.now();
  try { await m.sweep(); } catch (e) { console.error("monitor:", (e as Error).message.split("\n")[0]); }
  if (process.argv.includes("--once")) break;
  while (!stopping && Date.now() - t < every) await new Promise((r) => setTimeout(r, 1000));
} while (!stopping);
await Promise.all([svc.store.close(), transfers.close()]);
