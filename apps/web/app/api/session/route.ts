import { cookies } from "next/headers";
import { writeGate } from "../../../lib/auth";
import { auth, handle, json, SESSION_COOKIE } from "../../../lib/server";

export const GET = () => handle(async () => {
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  return json(session ? { ...session, writeBlocked: writeGate(session.base, process.env) } : null);
});
