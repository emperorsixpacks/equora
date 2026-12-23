import { cookies } from "next/headers";
import { writeGate } from "../../../lib/auth";
import { adapter, auth, BadRequest, handle, json, sameOrigin, SESSION_COOKIE, units } from "../../../lib/server";

/** Returns unsigned calls for the signed-in wallet only. The server never signs or submits. */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session) return json({ error: "Verify your wallets first." }, 401);
  const blocked = writeGate(session.base, process.env);
  if (blocked) return json({ error: blocked }, 403);

  const { action, amount } = await req.json();
  const owner = session.base;
  const prepare = {
    supply: () => adapter.prepareSupply(owner, units(amount, 18)),
    borrow: () => adapter.prepareBorrow(owner, units(amount, 6)),
    repayPartial: () => adapter.prepareRepay(owner, "partial", units(amount, 6)),
    repayFull: () => adapter.prepareRepay(owner, "full"),
    withdraw: () => adapter.prepareWithdraw(owner, units(amount, 18)),
  }[action as string];
  if (!prepare) throw new BadRequest("unknown action");
  return json({ calls: await prepare().catch((e) => { throw new BadRequest(e.message.split("\n")[0]); }) });
});
