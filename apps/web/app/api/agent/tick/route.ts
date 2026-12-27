import { createHash, timingSafeEqual } from "node:crypto";
import { creditError } from "../../../../lib/credit";
import { handle, json } from "../../../../lib/server";
import { treasuryAgent } from "../../../../lib/treasury-agent";

export const maxDuration = 60;

const same = (a: string, b: string) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

/**
 * The scheduler's clock. The background worker calls this every few seconds with AGENT_TICK_SECRET;
 * each due account runs one bounded cycle under its own lease. No session, no owner data returned.
 */
export const POST = (req: Request) => handle(async () => {
  const secret = process.env.AGENT_TICK_SECRET;
  if (!secret || secret.length < 32) return json({ error: "The agent scheduler is not configured.", code: "AGENT_SCHEDULER_OFF" }, 503);
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "");
  if (!same(given, secret)) return json({ error: "unauthorized" }, 401);
  try {
    const ran = await (await treasuryAgent()).tick(`tick-${process.env.VERCEL_REGION ?? "local"}-${Date.now().toString(36)}`, 40_000);
    return json({ ran: ran.length, outcomes: ran.map((r) => r.outcome) });
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});
