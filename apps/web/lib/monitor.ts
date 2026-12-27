import "server-only";
import { createMonitor, type Monitor } from "../../../packages/credit/src/monitor";
import { XOXNO_APP_LTV_BPS } from "../../../packages/credit/src/setup";
import { bridgeEnv, store as transfers } from "./bridge";
import { credit } from "./credit";
import { riskFor } from "./risk";
import { xoxno } from "./xoxno";

/** The same deterministic monitor the worker runs, here for the signed-in owner. No model is involved. */
const globals = globalThis as { equoraMonitor?: Promise<Monitor> };
export function monitor() {
  return (globals.equoraMonitor ??= (async () => createMonitor({
    svc: await credit(),
    xoxno: xoxno(),
    appLtvBps: XOXNO_APP_LTV_BPS,
    morpho: async (base) => {
      const { warnings, facts } = await riskFor(base as `0x${string}`, null);
      return { label: String(facts.figures.network), alerts: warnings };
    },
    transfers: async (o) => (await (await transfers()).list(bridgeEnv, o.base, o.stellar)).map((t) => ({
      id: t.id, direction: t.direction, state: t.state, error: t.error, updatedAt: t.updatedAt ?? new Date(), amount: t.amount,
    })),
  }))().catch((e) => { globals.equoraMonitor = undefined; throw e; }));
}
