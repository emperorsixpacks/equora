import { bridgeEnv, session, store } from "../../../lib/bridge";
import { BadRequest, handle, json, sameOrigin } from "../../../lib/server";

const view = ({ message, attestation, ...t }: Awaited<ReturnType<Awaited<ReturnType<typeof store>>["list"]>>[number]) => t;

export const GET = () => handle(async () => {
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  return json((await (await store()).list(bridgeEnv, user.base, user.stellar)).map(view));
});

/** Accepts a candidate burn hash. The worker verifies everything about it independently. */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const { direction, burnTx } = await req.json();
  const pattern = direction === "to_stellar" ? /^0x[0-9a-f]{64}$/ : direction === "to_base" ? /^[0-9a-f]{64}$/ : null;
  const hash = String(burnTx).trim().toLowerCase();
  if (!pattern?.test(hash)) throw new BadRequest("that is not a transaction hash for the source chain");
  return json(view(await (await store()).register({
    env: bridgeEnv, direction, burnTx: hash, baseAddress: user.base, stellarAddress: user.stellar,
  })));
});
