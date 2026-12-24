import { cookies } from "next/headers";
import { explain, rateLimiter } from "../../../lib/assistant";
import { riskFor } from "../../../lib/risk";
import { auth, BadRequest, handle, json, sameOrigin, SESSION_COOKIE } from "../../../lib/server";

const allow = rateLimiter(10, 5 * 60_000);

export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session) return json({ error: "Verify your wallets first." }, 401);
  const key = process.env.GROQ_API_KEY;
  if (!key) return json({ error: "The AI explanation is not set up on this deployment." }, 503);
  const { question, route } = await req.json();
  if (typeof question !== "string" || !question.trim() || question.length > 500)
    throw new BadRequest("ask a question of up to 500 characters");
  if (!allow(session.base)) return json({ error: "Too many questions. Try again in a few minutes." }, 429);
  const { facts } = await riskFor(session.base, typeof route === "string" ? route : null);
  return json({ answer: await explain(facts, question.trim(), key, process.env.GROQ_MODEL || undefined) });
});
