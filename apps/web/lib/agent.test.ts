import { describe, expect, it } from "vitest";
import { runAgent, validate, type Params, type Tool } from "./agent";

const P: Params = {
  type: "object", additionalProperties: false, required: ["grant", "amount"],
  properties: { grant: { type: "string", description: "", pattern: "^G\\d{1,3}$", maxLength: 4 }, amount: { type: "string", description: "", pattern: "^\\d{1,12}(\\.\\d{1,7})?$" } },
};

type Step = { calls?: { name: string; args: unknown }[]; text?: string };
/** A fake Groq that plays back scripted turns and records what it was sent. */
function groq(steps: Step[], seen: any[] = []) {
  let i = 0;
  return (async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(String(init.body)));
    const s = steps[Math.min(i++, steps.length - 1)]!;
    const message = s.calls
      ? { content: null, tool_calls: s.calls.map((c, k) => ({ id: `c${i}${k}`, type: "function", function: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) } })) }
      : { content: s.text };
    return new Response(JSON.stringify({ choices: [{ message }] }));
  }) as unknown as typeof fetch;
}
const tool = (name: string, extra: Partial<Tool> = {}, ran: Record<string, string>[] = []): Tool => ({
  name, description: name, parameters: P,
  run: async (a) => { ran.push(a); return { result: { ok: true }, summary: "ok", card: { type: "READY_TO_PAY", title: name, lines: [] } }; },
  ...extra,
});

describe("validate", () => {
  it("treats null optional arguments as absent", () => {
    const opt: Params = { ...P, required: ["grant"] };
    expect(validate(opt, '{"grant":"G1","amount":null}')).toEqual({ grant: "G1" });
    expect(() => validate(P, '{"grant":"G1","amount":null}')).toThrow(/must be a string/);
  });
  it("accepts exact, typed arguments", () => expect(validate(P, '{"grant":"G1","amount":"2.5"}')).toEqual({ grant: "G1", amount: "2.5" }));
  it.each([
    ['{"grant":"G1","amount":"2.5","recipient":"GABC"}', /unknown argument recipient/],
    ['{"grant":"G1","amount":2.5}', /must be a string/],
    ['{"grant":"G1","amount":"1e3"}', /format/],
    ['{"grant":"G1","amount":"-1"}', /format/],
    ['{"grant":"A1","amount":"1"}', /format/],
    ['{"grant":"G1"}', /missing amount/],
    ["not json", /JSON/],
    ["[1]", /object/],
  ])("rejects %s", (raw, err) => expect(() => validate(P, raw)).toThrow(err));
});

describe("runAgent", () => {
  it("runs local tools, returns the answer and cards from tool results only", async () => {
    const seen: any[] = [];
    const ran: Record<string, string>[] = [];
    const r = await runAgent({
      question: "can I pay 2?", apiKey: "k", tools: [tool("preview_payment", {}, ran)],
      fetcher: groq([{ calls: [{ name: "preview_payment", args: { grant: "G1", amount: "2" } }] }, { text: "Yes. PAID!" }], seen),
    });
    expect(ran).toEqual([{ grant: "G1", amount: "2" }]);
    expect(r.answer).toBe("Yes. PAID!");
    expect(r.cards.map((c) => c.type)).toEqual(["READY_TO_PAY"]); // prose saying PAID makes no PAID card
    expect(seen[0].tools[0].function.name).toBe("preview_payment");
    expect(seen[1].messages.at(-1)).toMatchObject({ role: "tool", content: '{"ok":true}' });
  });

  it("returns bad arguments and unknown tools to the model without running anything", async () => {
    const ran: Record<string, string>[] = [];
    const seen: any[] = [];
    const r = await runAgent({
      question: "q", apiKey: "k", tools: [tool("preview_payment", {}, ran)],
      fetcher: groq([{ calls: [{ name: "preview_payment", args: { grant: "G1", amount: "1", recipient: "GEVIL" } }, { name: "sign_anything", args: {} }] }, { text: "done" }], seen),
    });
    expect(ran).toEqual([]);
    expect(r.calls.map((c) => c.ok)).toEqual([false, false]);
    expect(seen[1].messages.filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content).error)).toEqual(["unknown argument recipient", "no tool named sign_anything"]);
  });

  it("allows one payment request per run", async () => {
    const ran: Record<string, string>[] = [];
    const pay = tool("create_payment_request", { effect: "payment" }, ran);
    const r = await runAgent({
      question: "pay twice", apiKey: "k", tools: [pay],
      fetcher: groq([{ calls: [{ name: "create_payment_request", args: { grant: "G1", amount: "1" } }, { name: "create_payment_request", args: { grant: "G1", amount: "1" } }] }, { text: "ok" }]),
    });
    expect(ran).toHaveLength(1);
    expect(r.calls[1]).toMatchObject({ ok: false, summary: "only one payment request per message" });
  });

  it("stops at the iteration and call budgets", async () => {
    const ran: Record<string, string>[] = [];
    const loop = groq([{ calls: [{ name: "t", args: { grant: "G1", amount: "1" } }, { name: "t", args: { grant: "G1", amount: "1" } }] }]);
    const r = await runAgent({ question: "q", apiKey: "k", tools: [tool("t", {}, ran)], fetcher: loop, limits: { iterations: 3, calls: 4, ms: 10_000 } });
    expect(r.stopped).toBe("ITERATIONS");
    expect(ran).toHaveLength(4);
    expect(r.calls).toHaveLength(6);
  });

  it("stops at the time budget", async () => {
    let t = 0;
    const r = await runAgent({
      question: "q", apiKey: "k", tools: [tool("t", { run: async () => { t += 20_000; return { result: {}, summary: "" }; } })], now: () => t,
      fetcher: groq([{ calls: [{ name: "t", args: { grant: "G1", amount: "1" } }] }]), limits: { iterations: 6, calls: 12, ms: 30_000 },
    });
    expect(r.stopped).toBe("TIME");
  });

  it("hides tool internals from the model and fails closed on provider errors", async () => {
    const seen: any[] = [];
    await runAgent({
      question: "q", apiKey: "k", tools: [tool("t", { run: async () => { throw new Error("pg password=hunter2"); } })],
      fetcher: groq([{ calls: [{ name: "t", args: { grant: "G1", amount: "1" } }] }, { text: "sorry" }], seen),
    });
    expect(JSON.stringify(seen[1].messages)).not.toContain("hunter2");
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    await expect(runAgent({ question: "q", apiKey: "k", tools: [], fetcher: down })).rejects.toThrow(/503/);
  });
});
