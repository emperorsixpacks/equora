import { LeaseLost, type Store } from "../../../packages/db/src/index";
import { advance, type Ports, type Route } from "../../../packages/workflows/src/index";
import type { Env } from "../../../packages/workflows/src/index";

/** Claims and advances one due transfer. Returns false when there is nothing to do. */
export async function tick(store: Store, env: Env, ports: Ports, route: Route, log: (line: string) => void = console.log) {
  const claim = await store.claim(env);
  if (!claim) return false;
  const { transfer } = claim;
  let progressed = false;
  const persist = async (patch: Parameters<Store["save"]>[1]) => {
    await store.save(claim, patch);
    if (patch.state && patch.state !== transfer.state) { progressed = true; log(`${transfer.id} ${transfer.state} -> ${patch.state}`); }
  };
  try {
    const patch = await advance(transfer, ports, route, persist);
    if (Object.keys(patch).length) await persist(patch);
  } catch (e) {
    if (e instanceof LeaseLost) return true;
    // Keep the state: a failed read says nothing about whether a transaction executed.
    const error = (e as Error).message.split("\n")[0]!.slice(0, 300);
    log(`${transfer.id} ${transfer.state} error: ${error}`);
    await store.save(claim, { error }).catch(() => {});
  }
  await store.release(claim, progressed);
  return true;
}
