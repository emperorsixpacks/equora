import { cookies } from "next/headers";
import { writeGate } from "../../../lib/auth";
import { auth, handle, json, sameOrigin, SESSION_COOKIE } from "../../../lib/server";

export const GET = () => handle(async () => {
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  return json(session ? { ...session, writeBlocked: writeGate(session.base, process.env) } : null);
});

export const DELETE = (req: Request) => handle(async () => {
  sameOrigin(req);
  const res = json({ ok: true });
  res.headers.set("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  return res;
});
