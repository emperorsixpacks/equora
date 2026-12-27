/**
 * The risk monitor worker: every MONITOR_INTERVAL_SECS (default 60) it checks every owner on
 * CREDIT_ENV with a credit account or a wallet pair proven at sign-in (their Base loan and CCTP
 * transfers too), settles what can be settled safely and stores findings. It needs no
 * model and no owner keys, and it never borrows, repays, sells or retries a payment. It also runs the
 * contract-event index and the treasury agent's clock (see below). Run it apart from
 * the bridge worker so neither can stall the other.
 *   pnpm monitor           keep running
 *   pnpm monitor --once    one pass, then exit
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createMonitor } from "../../../packages/credit/src/monitor";
import { createIndexer } from "../../../packages/credit/src/indexer";
import { XOXNO_APP_LTV_BPS, creditServiceFromEnv, morphoRiskFromEnv, transfersFromEnv, xoxnoFromEnv } from "../../../packages/credit/src/setup";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
const svc = await creditServiceFromEnv(process.env);
const transfers = transfersFromEnv(process.env);
const m = createMonitor({ svc, xoxno: xoxnoFromEnv(process.env), appLtvBps: XOXNO_APP_LTV_BPS, morpho: morphoRiskFromEnv(process.env), transfers: transfers.list });
const every = Math.max(15, Number(process.env.MONITOR_INTERVAL_SECS ?? 60)) * 1000;

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (stopping = true));
console.log(`monitor: ${svc.env}, every ${every / 1000}s`);

// The contract-event index: every few seconds, read new events from Stellar, record receipts for
// steps signed outside the app and wake the agent of any account whose intents or grants changed.
const indexer = createIndexer(svc);
const indexEvery = Math.max(5, Number(process.env.INDEX_SECS ?? 10)) * 1000;
if (!process.argv.includes("--once") && process.env.INDEXER_ENABLED !== "false") {
  console.log(`event index: every ${indexEvery / 1000}s`);
  void (async () => {
    while (!stopping) {
      try {
        const r = await indexer.pass();
        if (r.events) console.log(`event index: ledgers ${r.from}-${r.to}, ${r.events} new event(s), ${r.receipts} receipt(s), woke ${r.woke} agent(s)`);
      } catch (e) { console.error("event index:", (e as Error).message.split("\n")[0]); }
      const t = Date.now();
      while (!stopping && Date.now() - t < indexEvery) await new Promise((r) => setTimeout(r, 500));
    }
  })();
}

// The treasury agent's clock. The agent itself runs in the web app (one engine with the funding
// router); this only asks it every few seconds to run accounts that are due. Each run is leased per
// account in the database, so a duplicate or overlapping tick cannot double any action.
const tickUrl = process.env.AGENT_TICK_URL;
const tickSecret = process.env.AGENT_TICK_SECRET;
const tickEvery = Math.max(5, Number(process.env.AGENT_TICK_SECS ?? 10)) * 1000;
if (tickUrl && tickSecret && !process.argv.includes("--once")) {
  console.log(`agent clock: ${new URL(tickUrl).host}, every ${tickEvery / 1000}s`);
  void (async () => {
    while (!stopping) {
      try {
        const res = await fetch(tickUrl, { method: "POST", headers: { authorization: `Bearer ${tickSecret}` }, signal: AbortSignal.timeout(65_000) });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) console.error(`agent tick: HTTP ${res.status} ${body.code ?? ""}`);
        else if (body.ran) console.log(`agent tick: ${body.ran} run(s): ${body.outcomes.join(", ")}`);
      } catch (e) { console.error("agent tick:", (e as Error).message.split("\n")[0]); }
      const t = Date.now();
      while (!stopping && Date.now() - t < tickEvery) await new Promise((r) => setTimeout(r, 500));
    }
  })();
}
do {
  const t = Date.now();
  try { await m.sweep(); } catch (e) { console.error("monitor:", (e as Error).message.split("\n")[0]); }
  if (process.argv.includes("--once")) break;
  while (!stopping && Date.now() - t < every) await new Promise((r) => setTimeout(r, 1000));
} while (!stopping);
await Promise.all([svc.store.close(), transfers.close()]);
