import { cookies } from "next/headers";
import { auth, BadRequest, handle, json, sameOrigin, SESSION_COOKIE, sessionCookie } from "../../../../lib/server";

async function current() {
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session) throw new BadRequest("Sign in with your Base and Stellar wallets first.");
  return session;
}

/**
 * Links a Solana wallet to the signed-in session: { step: "challenge", solana } returns a message to sign,
 * { step: "verify", nonce, signature } (base64) checks it and reissues the session with the address.
 */
export const POST = (req: Request) => handle(async () => {
  const origin = sameOrigin(req);
  const session = await current();
  const body = await req.json();
  if (body.step === "challenge") {
    try { return json(auth.linkChallenge(origin, session, body.solana)); }
    catch (e) { throw new BadRequest((e as Error).message); }
  }
  if (body.step === "verify") {
    if (typeof body.nonce !== "string" || typeof body.signature !== "string") throw new BadRequest("missing nonce or signature");
    let token: string;
    try { token = auth.linkVerify(body.nonce, Uint8Array.from(Buffer.from(body.signature, "base64")), session, origin); }
    catch (e) { throw new BadRequest((e as Error).message); }
    const res = json({ ok: true });
    res.headers.set("set-cookie", sessionCookie(token, session.exp, origin));
    return res;
  }
  throw new BadRequest("unknown step");
});

export const DELETE = (req: Request) => handle(async () => {
  const origin = sameOrigin(req);
  const session = await current();
  const res = json({ ok: true });
  res.headers.set("set-cookie", sessionCookie(auth.unlink(session), session.exp, origin));
  return res;
});
