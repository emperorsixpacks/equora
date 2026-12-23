import { auth, BadRequest, handle, json, sameOrigin, SESSION_COOKIE } from "../../../../lib/server";

export const POST = (req: Request) => handle(async () => {
  const origin = sameOrigin(req);
  const body = await req.json();
  const token = await auth.verify(body.nonce, body.baseSignature, body.stellarSignature)
    .catch((e) => { throw new BadRequest(e.message.split("\n")[0]); });
  const res = json({ ok: true });
  res.headers.set("set-cookie",
    `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=3600${origin.startsWith("https") ? "; Secure" : ""}`);
  return res;
});
