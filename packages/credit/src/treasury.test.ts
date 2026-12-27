import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { createHash } from "node:crypto";
import { ACT, ACT_ALL, type GrantView, type IntentView } from "./index";
import { DEFAULT_POLICY, amountMessage, assess, dueDates, obligationMessage, occurrenceKey, policyMessage, validatePolicy, verifyStellarMessage, type Snapshot } from "./treasury";

const U = 10_000_000n;
const VENDOR = Keypair.random().publicKey();
const NOW = 1_000_000n;

const grant = (over: Partial<GrantView["terms"]> = {}, status: GrantView["status"] = "Active"): GrantView & { id: number } => ({
  id: 1, delegate: Keypair.random().publicKey(), status, revision: 1, validFrom: 0n, periodSecs: 2_592_000n,
  terms: { maxPerPayment: 5n * U, periodCap: 15n * U, lifetimeCap: null, validUntil: NOW + 86_400n, recipients: [VENDOR], actions: ACT_ALL, ...over },
  windowSpent: 0n, windowEndsAt: NOW + 86_400n, lifetimeSpent: 0n, nextSequence: 1n, ledgerTime: NOW, windowCommitted: 0n, lifetimeCommitted: 0n,
});
const intent = (reserved: bigint, blocker = reserved >= 5n * U ? "OK" : "NOT_FULLY_FUNDED", state: IntentView["state"] = "Open"): IntentView => ({
  id: 1n, digest: "00", recipient: VENDOR, target: 5n * U, reserved, expiresAt: NOW + 3600n, grantId: 1, grantRevision: 1, accountRevision: 1,
  state, createdAt: NOW, closedAt: 0n, blocker, ledgerTime: NOW,
} as IntentView);
const ob = { amount: 5n * U, recipient: VENDOR, grantRow: "g1", leadMinutes: 30, graceMinutes: 60, label: "Hosting" };

/** The plan's demo: 3 USDC in the treasury, floor 1, so 2 free; a 5 USDC obligation due now. */
function demo(over: Partial<Snapshot> = {}): Snapshot {
  return {
    now: NOW, account: { balance: 3n * U, reserved: 0n, floor: 1n * U, paused: false }, policy: DEFAULT_POLICY,
    occurrences: [{ id: "o1", dueAt: NOW + 600n, status: "scheduled", intentRow: null, obligation: ob }],
    grants: { g1: grant() }, intents: {}, ...over,
  };
}

describe("assess", () => {
  it("opens a due occurrence inside its lead time, and waits before it", () => {
    expect(assess(demo()).actions).toEqual([{ kind: "open", occurrence: "o1", amount: 5n * U, deadline: NOW + 600n + 3600n }]);
    const early = demo({ occurrences: [{ ...demo().occurrences[0]!, dueAt: NOW + 3600n }] });
    expect(assess(early).actions).toEqual([]);
  });

  it("reserves the 2 free above the floor and quotes exactly the missing 3", () => {
    const s = demo({ occurrences: [{ ...demo().occurrences[0]!, status: "open", intentRow: "i1" }], intents: { i1: intent(0n) } });
    const a = assess(s);
    expect(a.actions).toEqual([
      { kind: "reserve", occurrence: "o1", intentRow: "i1", amount: 2n * U },
      { kind: "quote", occurrence: "o1", intentRow: "i1", missing: 3n * U },
    ]);
    expect([a.free, a.remainingDue, a.shortfall]).toEqual([2n * U, 5n * U, 3n * U]);
  });

  it("settles a funded intent, once, and only with autoSettle", () => {
    const s = demo({ account: { balance: 6n * U, reserved: 5n * U, floor: U, paused: false }, occurrences: [{ ...demo().occurrences[0]!, status: "open", intentRow: "i1" }], intents: { i1: intent(5n * U) } });
    expect(assess(s).actions).toEqual([{ kind: "settle", occurrence: "o1", intentRow: "i1" }]);
    expect(assess({ ...s, policy: { ...DEFAULT_POLICY, autoSettle: false } }).actions).toEqual([{ kind: "wait", occurrence: "o1", reason: "AUTO_SETTLE_OFF" }]);
    expect(assess({ ...s, intents: { i1: intent(5n * U, "OK", "Settled") } }).actions).toEqual([]);
  });

  it("never reserves the same free cash twice and funds the earliest deadline first", () => {
    const two = demo({
      occurrences: [
        { ...demo().occurrences[0]!, id: "early", status: "open", intentRow: "a" },
        { ...demo().occurrences[0]!, id: "late", status: "open", intentRow: "b" },
      ],
      intents: { a: intent(0n), b: intent(0n) },
    });
    const a = assess(two);
    expect(a.actions.filter((x) => x.kind === "reserve")).toEqual([{ kind: "reserve", occurrence: "early", intentRow: "a", amount: 2n * U }]);
    expect(a.actions.filter((x) => x.kind === "quote").map((x) => (x as { missing: bigint }).missing)).toEqual([3n * U, 5n * U]);
    expect([a.remainingDue, a.shortfall]).toEqual([10n * U, 8n * U]);
  });

  it("blocks instead of acting on a revoked, expired, unflagged or over-policy grant", () => {
    const cases: [Partial<Snapshot>, string][] = [
      [{ grants: { g1: grant({}, "Revoked") } }, "GRANT_REVOKED"],
      [{ grants: { g1: grant({ validUntil: NOW }) } }, "GRANT_EXPIRED"],
      [{ grants: { g1: grant({ actions: ACT.reserve | ACT.settle }) } }, "GRANT_CANNOT_OPEN"],
      [{ grants: { g1: grant({ recipients: [Keypair.random().publicKey()] }) } }, "RECIPIENT_NOT_ALLOWED"],
      [{ policy: { ...DEFAULT_POLICY, maxPayment: 4n * U } }, "OVER_POLICY_MAX_PAYMENT"],
      [{ policy: { ...DEFAULT_POLICY, autoOpen: false } }, "AUTO_OPEN_OFF"],
      [{ grants: {} }, "GRANT_NOT_FOUND"],
      [{ account: { balance: 3n * U, reserved: 0n, floor: U, paused: true } }, "ACCOUNT_PAUSED"],
    ];
    for (const [over, reason] of cases) expect(assess(demo(over)).actions).toEqual([{ kind: "block", occurrence: "o1", reason }]);
  });

  it("does not reserve without the RESERVE flag, and passes chain blockers through", () => {
    const open = { occurrences: [{ ...demo().occurrences[0]!, status: "open" as const, intentRow: "i1" }] };
    const noReserve = assess(demo({ ...open, grants: { g1: grant({ actions: ACT.open | ACT.settle }) }, intents: { i1: intent(0n) } }));
    expect(noReserve.actions).toEqual([{ kind: "quote", occurrence: "o1", intentRow: "i1", missing: 5n * U }]);
    expect(assess(demo({ ...open, intents: { i1: intent(0n, "GRANT_REVOKED") } })).actions).toEqual([{ kind: "block", occurrence: "o1", reason: "GRANT_REVOKED" }]);
  });
});

describe("occurrences and approvals", () => {
  it("lists due dates up to a horizon and keys them stably", () => {
    const first = new Date("2026-12-28T10:00:00Z");
    expect(dueDates({ firstDueAt: first, intervalDays: null, maxOccurrences: 1 }, first.getTime()).map((d) => d.seq)).toEqual([1]);
    const weekly = dueDates({ firstDueAt: first, intervalDays: 7, maxOccurrences: 3 }, first.getTime() + 30 * 86_400_000);
    expect(weekly.map((d) => d.dueAt.toISOString())).toEqual(["2026-12-28T10:00:00.000Z", "2027-01-04T10:00:00.000Z", "2027-01-11T10:00:00.000Z"]);
    const k = { env: "testnet", accountId: "a", obligationId: "o", revision: 1, dueAt: first };
    expect(occurrenceKey(k)).toBe(occurrenceKey({ ...k }));
    expect(occurrenceKey(k)).not.toBe(occurrenceKey({ ...k, revision: 2 }));
  });

  it("validates the operating policy and caps new debt at the pilot limit", () => {
    expect(validatePolicy({}).routes).toEqual(["wallet", "base-wallet", "solana-wallet", "xoxno"]);
    expect(validatePolicy({ maxPayment: "5", cashTarget: "3" }).maxPayment).toBe(5n * U);
    expect(() => validatePolicy({ routes: ["aave"] })).toThrow(/Routes/);
    expect(() => validatePolicy({ maxNewDebt: "26" })).toThrow(/25 USDC/);
    expect(() => validatePolicy({ intervalSecs: 5 })).toThrow(/interval/);
  });

  it("verifies only the owner's SEP-53 signature over the exact text", () => {
    const owner = Keypair.random();
    const msg = policyMessage({ origin: "https://app", network: "testnet", contract: "C", revision: 1, policy: DEFAULT_POLICY });
    const sig = Buffer.from(owner.sign(createHash("sha256").update(`Stellar Signed Message:\n${msg}`).digest())).toString("base64");
    expect(verifyStellarMessage(owner.publicKey(), msg, sig)).toBe(true);
    expect(verifyStellarMessage(owner.publicKey(), msg + " ", sig)).toBe(false);
    expect(verifyStellarMessage(Keypair.random().publicKey(), msg, sig)).toBe(false);
    expect(verifyStellarMessage(owner.publicKey(), msg, "not base64!")).toBe(false);
    const ob2 = obligationMessage({ origin: "https://app", network: "testnet", contract: "C", terms: {
      label: "Hosting", recipient: VENDOR, amount: 5n * U, grantId: 1, firstDueAt: new Date(0), intervalDays: null, maxOccurrences: 1, leadMinutes: 30, graceMinutes: 60,
    } });
    expect(ob2).toContain("Pay 5 USDC to");
  });
});

describe("variable bills", () => {
  const variable = (amount: bigint | null) => demo({ occurrences: [{ ...demo().occurrences[0]!, obligation: { ...ob, amount, cap: 5n * U } }] });

  it("wait for the owner's signed amount, counted at the cap meanwhile, and never open without it", () => {
    const a = assess(variable(null));
    expect(a.actions).toEqual([{ kind: "wait", occurrence: "o1", reason: "AMOUNT_NEEDED" }]);
    expect(a.remainingDue).toBe(5n * U);
  });
  it("open for exactly the signed amount, not the cap", () => {
    expect(assess(variable(3n * U)).actions).toEqual([{ kind: "open", occurrence: "o1", amount: 3n * U, deadline: NOW + 600n + 3600n }]);
    expect(assess(variable(3n * U)).remainingDue).toBe(3n * U);
  });
  it("are missed, not paid late, when no amount is signed before the deadline", () => {
    const late = variable(null);
    expect(assess({ ...late, now: NOW + 600n + 3600n - 200n }).actions).toEqual([{ kind: "block", occurrence: "o1", reason: "MISSED_DEADLINE" }]);
  });
  it("still obey the policy's largest payment", () => {
    expect(assess({ ...variable(3n * U), policy: { ...DEFAULT_POLICY, maxPayment: 2n * U } }).actions).toEqual([{ kind: "block", occurrence: "o1", reason: "OVER_POLICY_MAX_PAYMENT" }]);
  });
  it("sign a cap in the bill and an exact amount bound to one payment", () => {
    const terms = { label: "Utilities", recipient: VENDOR, amount: 8n * U, grantId: 1, firstDueAt: new Date(0), intervalDays: 30, maxOccurrences: 3, leadMinutes: 60, graceMinutes: 60 };
    const fixed = obligationMessage({ origin: "o", network: "testnet", contract: "C", terms });
    const capped = obligationMessage({ origin: "o", network: "testnet", contract: "C", terms: { ...terms, variable: true } });
    expect(fixed).toContain("Pay 8 USDC");
    expect(capped).toContain("Pay up to 8 USDC");
    expect(capped.split("\n").at(-1)).not.toBe(fixed.split("\n").at(-1));
    // A fixed bill hashes as it did before variable bills existed.
    expect(obligationMessage({ origin: "o", network: "testnet", contract: "C", terms: { ...terms, variable: false } })).toBe(fixed);
    const m = (amount: bigint, key = "k1") => amountMessage({ origin: "o", network: "testnet", contract: "C", label: "Utilities", recipient: VENDOR, dueAt: new Date(0), key, amount, cap: 8n * U });
    expect(m(3n * U)).toContain("Pay exactly 3 USDC");
    expect(m(3n * U)).not.toBe(m(4n * U));
    expect(m(3n * U)).not.toBe(m(3n * U, "k2"));
  });
});
