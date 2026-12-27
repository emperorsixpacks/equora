import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { degradedReasons } from "../../../packages/credit/src/agent";

/**
 * LLM outage: the treasury agent's scheduled run must never need the model. Starting at the clock
 * endpoint, follow every relative import the run can load and prove none of them reaches Groq, the
 * assistant runtime or GROQ_API_KEY. If Groq is down or the key is unset, opening, reserving,
 * approvals and settlement go on; only the chat assistant stops.
 */
const ROOT = resolve(__dirname, "../../..");
const ENTRY = resolve(ROOT, "apps/web/app/api/agent/tick/route.ts");
const MODEL = [/api\.groq\.com/i, /GROQ_API_KEY/];
/** The chat runtime, its tools and the assistant: the only code that talks to the model. */
const CHAT = ["apps/web/lib/agent.ts", "apps/web/lib/agent-tools.ts", "apps/web/lib/assistant.ts"];

function graph(entry: string) {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = resolve(dirname(file), m[1]!);
      const hit = [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base].find((p) => existsSync(p) && /\.tsx?$/.test(p));
      if (hit) walk(hit);
    }
  };
  walk(entry);
  return [...seen];
}

describe("the treasury agent without the model", () => {
  const files = graph(ENTRY);
  it("follows the scheduler's real code path", () => {
    const rel = files.map((f) => f.slice(ROOT.length + 1));
    expect(rel).toContain("packages/credit/src/agent.ts");
    expect(rel).toContain("packages/credit/src/treasury.ts");
    expect(rel).toContain("apps/web/lib/treasury-agent.ts");
  });
  it("loads nothing that calls Groq or needs its key", () => {
    const offenders = files.flatMap((f) => MODEL.filter((re) => re.test(readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))).map((re) => `${f.slice(ROOT.length + 1)}: ${re}`));
    expect(offenders).toEqual([]);
    expect(files.map((f) => f.slice(ROOT.length + 1)).filter((f) => CHAT.includes(f))).toEqual([]);
  });
});

describe("degraded state", () => {
  const base = { state: { enabled: true, nextRunAt: new Date(1_000_000).toISOString(), lastOutcome: "NO_ACTION", leaseHolder: null, leaseExpiresAt: null }, running: false, intervalSecs: 60, chainRead: true, paused: false, liveGrant: true };
  it("is healthy when the clock is on time", () => expect(degradedReasons({ ...base, now: 1_000_000 + 60_000 })).toEqual([]));
  it("names a stopped clock, a failed run, a crashed lease, a paused account and a missing grant", () => {
    expect(degradedReasons({
      ...base, now: 1_000_000 + 10 * 60_000, chainRead: false, paused: true, liveGrant: false,
      state: { ...base.state, lastOutcome: "FAILED_RECOVERABLE", leaseHolder: "tick-x", leaseExpiresAt: new Date(1_000_000).toISOString() },
    })).toEqual(["CLOCK_STOPPED", "LAST_RUN_FAILED", "RUN_INTERRUPTED", "CHAIN_UNREADABLE", "ACCOUNT_PAUSED", "NO_LIVE_GRANT"]);
  });
  it("says nothing while the agent is off", () => expect(degradedReasons({ ...base, liveGrant: false, state: { ...base.state, enabled: false } })).toEqual([]));
});
