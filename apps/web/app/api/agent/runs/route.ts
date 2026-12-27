import { DEFAULT_MODEL, runAgent } from "../../../../lib/agent";
import { agentTools } from "../../../../lib/agent-tools";
import { rateLimiter } from "../../../../lib/assistant";
import { session } from "../../../../lib/bridge";
import { credit, creditError } from "../../../../lib/credit";
import { BadRequest, handle, json, sameOrigin } from "../../../../lib/server";
import { digest } from "../../../../../../packages/credit/src/index";

const allow = rateLimiter(12, 5 * 60_000);

/**
 * One owner message to the agent. { message, runKey, history? }. `runKey` is a fresh ID per message
 * from the client: retrying the same message cannot create a second payment request.
 */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  if (process.env.AGENT_TOOLS_ENABLED === "false") return json({ error: "The agent is switched off on this deployment.", code: "AGENT_TOOLS_DISABLED" }, 503);
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return json({ error: "The agent is not set up on this deployment.", code: "AGENT_UNAVAILABLE" }, 503);
  const body = await req.json().catch(() => ({}));
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message || message.length > 500) throw new BadRequest("send a message of up to 500 characters");
  if (typeof body.runKey !== "string" || !/^[\w-]{8,64}$/.test(body.runKey)) throw new BadRequest("missing run key");
  const history = Array.isArray(body.history)
    ? body.history.filter((m: any) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string").slice(-6)
    : [];
  if (!allow(user.stellar)) return json({ error: "Too many messages. Try again in a few minutes." }, 429);

  try {
    const svc = await credit();
    const model = process.env.GROQ_MODEL || DEFAULT_MODEL;
    const store = svc.store;
    const started = Date.now();
    const runId = await store.addRun(svc.env, user.stellar, body.runKey, model);
    try {
      const { tools, context } = await agentTools({ svc, owner: user.stellar, base: user.base, solana: user.solana, runKey: body.runKey });
      const result = await runAgent({
        question: message, context, history, tools, apiKey, model,
        onCall: (e) => store.addToolEvent({ runId, tool: e.tool, argsDigest: digest(JSON.stringify(e.args)), ok: e.ok, summary: e.summary, ms: e.ms }).then(() => {}),
      });
      await store.finishRun(runId, result.stopped ? `stopped:${result.stopped}` : "done", Date.now() - started);
      return json({ run: runId, answer: result.answer, cards: result.cards, tools: result.calls.map(({ tool, ok }) => ({ tool, ok })) });
    } catch (e) {
      await store.finishRun(runId, "failed", Date.now() - started, [(e as Error).message, (e as { detail?: string }).detail].filter(Boolean).join(" | ").slice(0, 500));
      if (/HTTP 429/.test((e as Error).message)) return json({ error: "The AI service is busy. Try again in a minute.", code: "AGENT_RATE_LIMITED" }, 429);
      throw e;
    }
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});
