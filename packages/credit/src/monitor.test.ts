import { describe, expect, it } from "vitest";
import { createMonitor, type MonitorDeps } from "./monitor";
import type { FindingRow, PaymentRow } from "./store";

const WAD = 10n ** 18n;
const NOW = Date.parse("2026-12-28T12:00:00Z");
const ago = (s: number) => new Date(NOW - s * 1000).toISOString();

function world(o: { paused?: boolean; grantStatus?: string; payments?: Partial<PaymentRow>[]; accountFails?: boolean; proposal?: string } = {}) {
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
    latestProposal: async () => (o.proposal ? { status: o.proposal, expiresAt: ago(-600) } : null),
    markGrantRevoked: async (id: string) => { calls.push(`revoke ${id}`); return { id }; },
    releaseSigning: async (id: string) => { calls.push(`release ${id}`); return { ...payments.find((p) => p.id === id)!, status: "awaiting_owner", reason: "SIGNER_INTERRUPTED" }; },
    saveFindings: async (_e: string, _o: string, findings: FindingRow[], checked: string[]) => { saved.push({ findings, checked }); },
    addMonitorRun: async () => {},
    findings: async () => saved.at(-1)!.findings.map((f) => ({ ...f, resolvedAt: null })),
  };
  const chain = {
    account: async () => { if (o.accountFails) throw new Error("rpc timeout"); return { policy: { paused: !!o.paused } }; },
    grant: async () => ({ status: o.grantStatus ?? "Active", ledgerTime: 1000n, terms: { validUntil: 1_000_000n } }),
    usdcBalance: async () => 10_000_000n,
  };
  const svc = {
    env: "testnet", store, chain,
    reconcile: async (_a: string, p: PaymentRow) => { calls.push(`reconcile ${p.id}`); return { ...p, status: "confirmed" }; },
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
