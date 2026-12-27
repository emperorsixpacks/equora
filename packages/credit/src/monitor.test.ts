import { describe, expect, it } from "vitest";
import { createMonitor, type MonitorDeps } from "./monitor";
import type { FindingRow, PaymentRow } from "./store";

const WAD = 10n ** 18n;
const NOW = Date.parse("2026-12-28T12:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

type IntentSpec = { reserved: bigint; target: bigint; expiresIn: bigint; blocker: string; state?: string };
function world(o: { paused?: boolean; grantStatus?: string; payments?: Partial<PaymentRow>[]; accountFails?: boolean; proposal?: string; intent?: IntentSpec } = {}) {
  const saved: { findings: FindingRow[]; checked: string[] }[] = [];
  const calls: string[] = [];
  const payments: PaymentRow[] = (o.payments ?? []).map((p, i) => ({
    id: `p${i}`, accountId: "a1", grantRow: "g1", idempotencyKey: "k", requestedBy: "agent", recipient: "GV", amount: "20000000", memo: null,
    status: "created", reason: null, txHash: null, sequence: null, ledger: null, createdAt: ago(600), updatedAt: ago(600), ...p,
  }));
  const store = {
    accounts: async () => [{ id: "a1", env: "testnet", owner: "GOWNER", contract: "CACCT", name: "Ops", deployTx: "", createdAt: "" }],
    grants: async () => [{ id: "g1", accountId: "a1", label: "Bot", delegate: "GD", status: "active", grantId: 1, createTx: "", revokeTx: null, createdAt: "" }],
    payments: async () => payments,
    intents: async () => (o.intent ? [{ id: "i1", status: "open", intentId: "1", purpose: "invoice 7" }] : []),
    intent: async () => ({ id: "i1", status: "open", intentId: "1", purpose: "invoice 7" }),
    latestProposal: async () => (o.proposal ? { status: o.proposal, expiresAt: ago(-600) } : null),
    markGrantRevoked: async (id: string) => { calls.push(`revoke ${id}`); return { id }; },
    releaseSigning: async (id: string) => { calls.push(`release ${id}`); return { ...payments.find((p) => p.id === id)!, status: "awaiting_owner", reason: "SIGNER_INTERRUPTED" }; },
    saveFindings: async (_e: string, _o: string, findings: FindingRow[], checked: string[]) => { saved.push({ findings, checked }); },
    addMonitorRun: async () => {},
    findings: async () => saved.at(-1)!.findings.map((f) => ({ ...f, resolvedAt: null })),
  };
  const chain = {
    account: async () => { if (o.accountFails) throw new Error("rpc timeout"); return { policy: { paused: !!o.paused }, intents: !!o.intent }; },
    intent: async () => o.intent && ({ state: o.intent.state ?? "Open", reserved: o.intent.reserved, target: o.intent.target, ledgerTime: 1000n, expiresAt: 1000n + o.intent.expiresIn, blocker: o.intent.blocker, grantId: 1 }),
    grant: async () => ({ status: o.grantStatus ?? "Active", ledgerTime: 1000n, terms: { validUntil: 1_000_000n } }),
    usdcBalance: async () => 10_000_000n,
  };
  const svc = {
    env: "testnet", store, chain,
    reconcile: async (_a: string, p: PaymentRow) => { calls.push(`reconcile ${p.id}`); return { ...p, status: "confirmed" }; },
    intents: { get: async () => { calls.push("sync i1"); return { status: "open", reason: null }; } },
  };
  return { svc: svc as unknown as MonitorDeps["svc"], saved, calls };
}
const xoxno = (health: bigint | null, liquidatable = false, stale = false): MonitorDeps["xoxno"] => ({
  market: async () => ({ ledger: 1, xlmConfig: { liquidationBps: 7512 }, xlmPrice: { valid: true, stale, deviation: false }, usdcPrice: { valid: true, stale: false, deviation: false } }),
  accounts: async () => [{ id: "407", collateralXlm: 1_000_000_000n, debtUsdc: 40_000_000n, collateralUsdWad: 11n * WAD, debtUsdWad: 4n * WAD, healthWad: health, liquidatable }],
});
const run = async (w: ReturnType<typeof world>, extra: Partial<MonitorDeps> = {}, recover = true) => {
  const m = createMonitor({ svc: w.svc, appLtvBps: 3500n, now: () => NOW, ...extra });
  return m.scan({ stellar: "GOWNER", base: "0xabc" }, { by: "worker", recover });
};
const codes = (r: { findings: { code: string }[] }) => r.findings.map((f) => f.code);

describe("intent monitor", () => {
  const U = 10_000_000n;
  it("flags an unfunded intent near its deadline as a shortage, and never borrows", async () => {
    const w = world({ intent: { reserved: 2n * U, target: 5n * U, expiresIn: 1800n, blocker: "NOT_FULLY_FUNDED" } });
    const r = await run(w);
    const f = r.findings.find((x) => x.code === "intent-short")!;
    expect(f).toMatchObject({ severity: "caution", title: "A 5 USDC intent for invoice 7 is 3 USDC short" });
    expect(f.detail).toMatch(/Nothing is borrowed unless you sign/);
    expect(w.calls).toContain("sync i1");
  });
  it("a shortage with a distant deadline is information only", async () => {
    const r = await run(world({ intent: { reserved: 0n, target: 5n * U, expiresIn: 86_400n, blocker: "NOT_FULLY_FUNDED" } }));
    expect(r.findings.find((x) => x.code === "intent-short")!.severity).toBe("info");
  });
  it("an expired or revoked intent holding cash must be released", async () => {
    for (const intent of [{ reserved: U, target: 5n * U, expiresIn: 0n, blocker: "INTENT_EXPIRED" }, { reserved: 5n * U, target: 5n * U, expiresIn: 600n, blocker: "GRANT_REVOKED" }]) {
      const f = (await run(world({ intent }))).findings.find((x) => x.code === "intent-releasable")!;
      expect(f.severity).toBe("caution");
      expect(f.detail).toMatch(/stays reserved until you release it/);
    }
  });
  it("a funded intent is ready; one the contract would refuse is blocked; a closed one is quiet", async () => {
    expect(codes(await run(world({ intent: { reserved: 5n * U, target: 5n * U, expiresIn: 600n, blocker: "OK" } })))).toContain("intent-ready");
    expect(codes(await run(world({ intent: { reserved: 5n * U, target: 5n * U, expiresIn: 600n, blocker: "PROTECTED_BALANCE" } })))).toContain("intent-blocked");
    expect(codes(await run(world({ intent: { reserved: 0n, target: 5n * U, expiresIn: 600n, blocker: "INTENT_CLOSED", state: "Settled" } }))).filter((c) => c.startsWith("intent"))).toEqual([]);
  });
  it("a read-only check does not sync intent rows", async () => {
    const w = world({ intent: { reserved: 0n, target: 5n * U, expiresIn: 600n, blocker: "NOT_FULLY_FUNDED" } });
    await run(w, {}, false);
    expect(w.calls).not.toContain("sync i1");
  });
});

describe("risk monitor", () => {
  it("a failed read is a stale finding, never a clean bill, and does not clear that source's findings", async () => {
    const w = world({ accountFails: true });
    const r = await run(w);
    expect(codes(r)).toEqual(["read-failed"]);
    expect(r.sources[0]).toMatchObject({ ok: false, kind: "credit" });
    expect(w.saved[0]!.checked).not.toContain("credit:a1");
  });
  it("a grant revoked on chain behind the app's back is marked revoked so its key is never used", async () => {
    const w = world({ grantStatus: "Revoked" });
    const r = await run(w);
    expect(w.calls).toContain("revoke g1");
    expect(r.recovered).toEqual([expect.objectContaining({ kind: "grant", to: "revoked", reason: "REVOKED_ON_CHAIN" })]);
    expect(codes(r)).toContain("grant-revoked-on-chain");
  });
  it("an interrupted signer (claim, no hash) is handed back to the owner, not retried", async () => {
    const w = world({ payments: [{ status: "signing", updatedAt: ago(300) }] });
    const r = await run(w);
    expect(w.calls).toEqual(["release p0"]);
    expect(r.recovered[0]).toMatchObject({ from: "signing", to: "awaiting_owner" });
    expect(r.findings.find((f) => f.code === "approval-waiting")?.action).toMatchObject({ kind: "approve_payment" });
  });
  it("a fresh claim is left alone; without recover nothing is written", async () => {
    const w = world({ payments: [{ status: "signing", updatedAt: ago(30) }, { status: "submitted", txHash: "h", updatedAt: ago(30) }] });
    const r = await run(w, {}, false);
    expect(w.calls).toEqual([]);
    expect(codes(r)).toEqual(["payment-unsettled"]);
  });
  it("a submitted payment is settled from chain", async () => {
    const w = world({ payments: [{ status: "submitted", txHash: "h" }] });
    const r = await run(w);
    expect(w.calls).toEqual(["reconcile p0"]);
    expect(r.recovered[0]).toMatchObject({ from: "submitted", to: "confirmed" });
    expect(codes(r)).not.toContain("payment-unsettled");
  });
  it("funds that arrived for an unsent payment ask for approval", async () => {
    const r = await run(world({ payments: [{ status: "needs_funds" }], proposal: "funded" }));
    expect(r.findings.find((f) => f.code === "funded-not-paid")).toMatchObject({ severity: "caution", action: { kind: "approve_payment", target: "a1/p0" } });
  });
  it("XOXNO danger carries a repay action; a stale price is reported", async () => {
    const r = await run(world(), { xoxno: xoxno((11n * WAD) / 10n, false, true) });
    const near = r.findings.find((f) => f.code === "near-liquidation")!;
    expect(near).toMatchObject({ severity: "danger", action: { kind: "xoxno_repay", target: "407" } });
    expect(codes(r)).toContain("stale");
    expect(r.positions[0]!.stress).toHaveLength(3);
  });
  it("a XOXNO read failure is stale and keeps XOXNO's old findings", async () => {
    const w = world();
    const r = await run(w, { xoxno: { market: async () => { throw new Error("rpc down"); }, accounts: async () => [] } });
    expect(r.findings.find((f) => f.source.kind === "xoxno")).toMatchObject({ code: "read-failed" });
    expect(w.saved[0]!.checked).not.toContain("xoxno");
  });
  it("a blocked or slow bridge transfer points to resume, never to burn again", async () => {
    const r = await run(world(), {
      transfers: async () => [
        { id: "t-blocked-1", direction: "to_stellar", state: "BLOCKED", error: "mint reverted", updatedAt: ago(3600), amount: "1" },
        { id: "t-slow-0001", direction: "to_stellar", state: "ATTESTATION_PENDING", error: null, updatedAt: ago(3600), amount: "1" },
        { id: "t-fresh-001", direction: "to_stellar", state: "ATTESTATION_PENDING", error: null, updatedAt: ago(60), amount: "1" },
      ],
    });
    expect(r.findings.filter((f) => f.source.kind === "bridge").map((f) => `${f.code}:${f.severity}`)).toEqual(["blocked:danger", "slow:caution"]);
    expect(r.findings.every((f) => !/burn again/i.test(f.detail) || /do not burn again/i.test(f.detail))).toBe(true);
  });
});
