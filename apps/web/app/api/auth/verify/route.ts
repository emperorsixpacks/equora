import { credit } from "../../../../lib/credit";
import { auth, BadRequest, handle, json, sameOrigin, SESSION_COOKIE } from "../../../../lib/server";

export const POST = (req: Request) => handle(async () => {
  const origin = sameOrigin(req);
  const body = await req.json();
  const token = await auth.verify(body.nonce, body.baseSignature, body.stellarSignature)
    .catch((e) => { throw new BadRequest(e.message.split("\n")[0]); });
  // Both wallets just signed one challenge: let the background monitor watch this owner's Base loan
  // and transfers too. Monitoring coverage only, so a database problem must not block sign-in.
  const user = auth.session(token);
  if (user) await credit().then((svc) => svc.store.linkOwner(svc.env, user.stellar, user.base)).catch((e) => console.error("owner link:", (e as Error).message.split("\n")[0]));
  const res = json({ ok: true });
  res.headers.set("set-cookie",
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600${origin.startsWith("https") ? "; Secure" : ""}`);
  return res;
});
