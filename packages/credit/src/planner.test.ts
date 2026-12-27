import { describe, expect, it } from "vitest";
import { borrowNeed, plan, planHash, treasuryUsable, type PlanInput } from "./planner";
import type { FundingRoute } from "./funding";

const U = 10_000_000n;
const route = (id: string, net: bigint, o: Partial<FundingRoute> = {}): FundingRoute => ({
  id, label: id, settlement: "NATIVE_STELLAR", network: "Stellar testnet", netToAccount: net, gross: null, fees: "0", borrowApy: 0.03,
  interest30d: "0.01", steps: [], risks: [], blockers: [], inApp: true, source: "test", observedAt: "2026-12-27T00:00:00Z", ...o,
});
// The demo: a 5 USDC delegated intent, account holds 2.5 with floor 0.5, so 2 is usable.
const base = (o: Partial<PlanInput> = {}): PlanInput => ({
  intent: { row: "i1", target: 5n * U, reserved: 0n, delegated: true, expiresAt: 0n },
  account: { balance: 25n * U / 10n, reserved: 0n, floor: U / 2n }, walletUsdc: 0n, routes: [], ...o,
});

describe("treasury cash", () => {
  it("keeps the floor for delegated intents and other intents' reservations", () => {
    expect(treasuryUsable(base().intent, base().account)).toBe(2n * U);
    expect(treasuryUsable({ ...base().intent, delegated: false }, base().account)).toBe(25n * U / 10n);
    expect(treasuryUsable(base().intent, { balance: 3n * U, reserved: 3n * U, floor: 0n })).toBe(0n);
  });
});

describe("plan", () => {
  it("uses cash, then the wallet, and needs no loan when they cover it", () => {
    const p = plan(base({ walletUsdc: 10n * U }));
    expect(p.recommended).toBe("own-funds");
    const own = p.options.find((o) => o.id === "own-funds")!;
    expect(own.legs.map((l) => [l.kind, l.amount])).toEqual([["reserve_cash", 2n * U], ["deposit", 3n * U]]);
    expect([own.uncovered, own.newDebt]).toEqual([0n, 0n]);
  });

  it("borrows only the residual, in one leg, when own funds fall short", () => {
    const input = base({ walletUsdc: U });
    expect(borrowNeed(input)).toBe(2n * U);
    const p = plan({ ...input, routes: [route("xoxno", 2n * U), route("base-morpho", 2n * U, { settlement: "CCTP", fees: "0.02" })] });
    expect(p.recommended).toBe("borrow:xoxno");
    const o = p.options.find((x) => x.id === "borrow:xoxno")!;
    expect(o.legs.filter((l) => l.kind === "borrow")).toHaveLength(1);
    expect(o.legs.map((l) => [l.kind, l.amount])).toEqual([["reserve_cash", 2n * U], ["deposit", U], ["borrow", 2n * U], ["deposit", 2n * U]]);
    expect(o.newDebt).toBe(2n * U);
    expect(p.options.find((x) => x.id === "own-funds")!.uncovered).toBe(2n * U);
  });

  it("excludes blocked or short routes with reasons and forces nothing", () => {
    const p = plan(base({ routes: [route("xoxno", U), route("kamino", 3n * U, { blockers: ["Link a Solana wallet first."] })] }));
    expect(p.recommended).toBeNull();
    expect(p.excluded.map((e) => e.routeId).sort()).toEqual(["kamino", "xoxno"]);
    expect(p.note).toMatch(/No route covers/);
  });

  it("prefers no debt over a cheaper-looking loan, and ignores wallet routes", () => {
    const p = plan(base({ walletUsdc: 5n * U, routes: [route("wallet", 3n * U, { settlement: "WALLET" }), route("xoxno", 3n * U)] }));
    expect(p.recommended).toBe("own-funds");
    expect(p.options.map((o) => o.id)).toEqual(["own-funds", "borrow:xoxno"]);
  });

  it("has nothing to fund once fully reserved, and hashes deterministically", () => {
    const full = plan(base({ intent: { ...base().intent, reserved: 5n * U } }));
    expect([full.remaining, full.recommended]).toEqual([0n, null]);
    expect(planHash(plan(base({ walletUsdc: 9n * U })))).toBe(planHash(plan(base({ walletUsdc: 9n * U }))));
    expect(planHash(plan(base({ walletUsdc: 9n * U })))).not.toBe(planHash(plan(base({ walletUsdc: U }))));
  });
});

describe("own USDC on another chain", () => {
  const baseWallet = (net: bigint, o: Partial<FundingRoute> = {}) => route("base-wallet", net, { settlement: "CCTP", debtFree: true, borrowApy: null, interest30d: null, fees: "0.01", network: "Base Sepolia → Stellar", ...o });
  it("bridges the owner's own Base USDC before any loan, with no new debt", () => {
    const input = base({ walletUsdc: U });
    const p = plan({ ...input, routes: [route("xoxno", 2n * U), baseWallet(2n * U)] });
    expect(p.recommended).toBe("bridge:base-wallet");
    const o = p.options.find((x) => x.id === "bridge:base-wallet")!;
    expect(o.newDebt).toBe(0n);
    expect(o.legs.map((l) => [l.kind, l.amount])).toEqual([["reserve_cash", 2n * U], ["deposit", U], ["bridge", 2n * U], ["deposit", 2n * U]]);
    expect(o.legs.some((l) => l.kind === "borrow")).toBe(false);
  });
  it("excludes a bridge that cannot deliver enough, with the reason", () => {
    const p = plan({ ...base(), routes: [baseWallet(U, { blockers: ["Your Base wallet holds 1 USDC; 3 is needed."] })] });
    expect(p.options.some((o) => o.id === "bridge:base-wallet")).toBe(false);
    expect(p.excluded.find((e) => e.routeId === "base-wallet")!.reasons[0]).toMatch(/Base wallet holds/);
  });
});

describe("holds across plans", () => {
  it("does not count cash another approved plan is about to use", () => {
    const free = plan(base({ walletUsdc: 10n * U }));
    expect(free.options.find((o) => o.id === "own-funds")!.legs.map((l) => [l.kind, l.amount])).toEqual([["reserve_cash", 2n * U], ["deposit", 3n * U]]);
    const held = plan(base({ walletUsdc: 10n * U, holds: { treasury: 2n * U, wallet: 8n * U } }));
    const own = held.options.find((o) => o.id === "own-funds")!;
    expect(own.legs.map((l) => [l.kind, l.amount])).toEqual([["deposit", 2n * U]]);
    expect(own.uncovered).toBe(3n * U);
    expect(held.note).toMatch(/No route covers/);
  });
  it("asks lenders only for what the held-back cash leaves", () => {
    expect(borrowNeed(base({ walletUsdc: 10n * U, holds: { treasury: 2n * U, wallet: 8n * U } }))).toBe(3n * U);
  });
});
