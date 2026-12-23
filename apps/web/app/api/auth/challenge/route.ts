import { auth, BadRequest, handle, json, sameOrigin } from "../../../../lib/server";

export const POST = (req: Request) => handle(async () => {
  const origin = sameOrigin(req);
  const body = await req.json();
  try { return json(auth.challenge(origin, body.base, body.stellar)); }
  catch (e) { throw new BadRequest((e as Error).message); }
});
