import { cookies } from "next/headers";
import { kamino } from "../../../../lib/kamino";
import { auth, handle, json, SESSION_COOKIE } from "../../../../lib/server";

export const dynamic = "force-dynamic";
/** The linked Solana wallet's standard Kamino obligation. Only the session's own verified address is read. */
export const GET = () => handle(async () => {
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session?.solana) return json({ error: "Link a Solana wallet first." }, 401);
  return json(await kamino.getPosition(session.solana));
});
