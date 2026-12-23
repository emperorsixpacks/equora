import { describe, expect, it } from "vitest";
import { buildRequest, explain, rateLimiter } from "./assistant";

const facts = { figures: { debt: "10.00 USDC" }, warnings: [] };
const reply = (content: string, status = 200) =>
  (async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status })) as typeof fetch;

describe("assistant", () => {
  it("sends a strict schema and no tools", () => {
    const request = buildRequest(facts, "how much do I owe?");
    expect(request.response_format.json_schema.strict).toBe(true);
    expect(request).not.toHaveProperty("tools");
    expect(request.messages[1]!.content).toContain("10.00 USDC");
  });
  it("returns only the answer text", async () => {
    expect(await explain(facts, "q", "key", undefined, reply('{"answer":" You owe 10. "}'))).toBe("You owe 10.");
  });
  it("fails closed on errors and malformed output", async () => {
    await expect(explain(facts, "q", "key", undefined, reply("", 429))).rejects.toThrow(/429/);
    await expect(explain(facts, "q", "key", undefined, reply("not json"))).rejects.toThrow(/usable/);
    await expect(explain(facts, "q", "key", undefined, reply('{"answer":""}'))).rejects.toThrow(/usable/);
  });
  it("retries a rejected generation once", async () => {
    let calls = 0;
    const flaky = (async () => (++calls === 1 ? reply("", 400) : reply('{"answer":"ok"}'))("")) as typeof fetch;
    expect(await explain(facts, "q", "key", undefined, flaky)).toBe("ok");
    expect(calls).toBe(2);
  });
  it("limits each wallet separately", () => {
    let t = 0;
    const allow = rateLimiter(2, 1000, () => t);
    expect([allow("a"), allow("a"), allow("a"), allow("b")]).toEqual([true, true, false, true]);
    t = 1001;
    expect(allow("a")).toBe(true);
  });
});
