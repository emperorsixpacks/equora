import { session } from "../../../lib/bridge";
import { credit, creditError } from "../../../lib/credit";
import { monitor } from "../../../lib/monitor";
import { handle, json, sameOrigin } from "../../../lib/server";

/** The last check of the signed-in owner's risk, as stored, with when the worker last ran. */
export const GET = () => handle(async () => {
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  try {
    const svc = await credit();
    const [findings, worker, owner] = await Promise.all([
      svc.store.findings(svc.env, user.stellar), svc.store.lastMonitorRun(svc.env, user.stellar, "worker"), svc.store.lastMonitorRun(svc.env, user.stellar, "owner"),
    ]);
    return json({ env: svc.env, findings, lastWorkerRun: worker, lastCheck: owner });
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});

/**
 * Check now: read every source fresh, settle what can be settled safely, and store the findings.
 * It moves no money and signs nothing for the owner.
 */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  try {
    const [m, svc] = await Promise.all([monitor(), credit()]);
    const report = await m.scan({ stellar: user.stellar, base: user.base }, { by: "owner", recover: true });
    return json({ ...report, lastWorkerRun: await svc.store.lastMonitorRun(svc.env, user.stellar, "worker") });
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});
