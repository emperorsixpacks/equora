/** Needs a disposable Postgres in TEST_DATABASE_URL (the same database the store tests use). */
import { randomBytes, randomUUID } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { afterAll, describe, expect, it } from "vitest";
import type { Credit } from "./index";
import { createIntentService, type BridgeTransfer } from "./intents";
import { createCreditStore } from "./store";

const url = process.env.TEST_DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora_test";
const store = createCreditStore(url);
await store.migrate();
afterAll(() => store.close());

const U = 10_000_000n;
const g = () => StrKey.encodeEd25519PublicKey(randomBytes(32));
const hex = () => randomBytes(32).toString("hex");
// Nothing here reads the chain: the intents are never opened on chain, so their views need no RPC.
const intents = createIntentService({ credit: {} as Credit, store, env: "testnet", key: () => Buffer.alloc(32), flags: { mainnetWrites: false, delegatePayments: false } });

async function account() {
  const owner = g();
  const a = (await store.addAccount({ env: "testnet", owner, contract: StrKey.encodeContract(randomBytes(32)), name: "bills", deployTx: hex() }))!;
  return { owner, a };
}
async function openIntent(accountId: string, amount: bigint) {
  const { row } = await store.addIntent({ accountId, grantRow: null, key: randomUUID(), by: "owner", recipient: g(), amount, purpose: null, digest: hex(), expiresAt: 9_999_999_999n });
  return (await store.setIntent(row.id, { status: "open" }))!;
}
/** An approved plan: 2 from the wallet, 3 bridged from Base, then deposited. */
async function bridgePlan(intentRow: string, routeId = "base-wallet") {
  const legs = [
    { kind: "deposit", amount: (2n * U).toString(), source: "wallet" },
    { kind: "bridge", amount: (3n * U).toString(), routeId, gross: "3.000301" },
    { kind: "deposit", amount: (3n * U).toString(), source: `bridge:${routeId}` },
  ];
  const p = await store.addPlan({ intentRow, hash: hex(), quote: { options: [{ id: `bridge:${routeId}`, legs }] }, expiresAt: new Date(Date.now() + 600_000) });
  return (await store.approvePlan(p.id, p.hash, `bridge:${routeId}`))!;
}
const transfer = (owner: string, over: Partial<BridgeTransfer> = {}): BridgeTransfer => ({
  id: randomUUID(), direction: "to_stellar", stellarAddress: owner, state: "ATTESTATION_PENDING", burnTx: `0x${hex()}`, mintTx: null, amount: null, fee: null, error: null, ...over,
});

describe("variable bill amounts", () => {
  it("are recorded only until the payment opens an intent", async () => {
    const { a } = await account();
    const grant = (await store.addPendingGrant(a.id, "agent", g(), "sealed"))!;
    const ob = (await store.addObligation({ accountId: a.id, grantRow: grant.id, label: "Utilities", recipient: g(), amount: 8n * U, firstDueAt: new Date(), intervalDays: null, maxOccurrences: 1, leadMinutes: 60, graceMinutes: 60, message: "m", variable: true }))!;
    expect(ob.variable).toBe(true);
    await store.addOccurrence({ obligationId: ob.id, seq: 1, dueAt: new Date(), key: hex() });
    const [o] = await store.occurrences(ob.id);
    expect(o!.amount).toBeNull();
    expect((await store.setOccurrenceAmount(o!.id, 3n * U, "msg", "sig"))!.amount).toBe((3n * U).toString());
    // The owner may change it while nothing is open...
    expect((await store.setOccurrenceAmount(o!.id, 4n * U, "msg", "sig"))!.amount).toBe((4n * U).toString());
    // ...and never once the agent opened the payment.
    const i = await openIntent(a.id, 4n * U);
    await store.setOccurrence(o!.id, { status: "open", intentRow: i.id });
    expect(await store.setOccurrenceAmount(o!.id, 5n * U, "msg", "sig")).toBeNull();
    expect((await store.occurrence(a.id, o!.id))!.amount).toBe((4n * U).toString());
  });
});

describe("bridge legs inside an intent", () => {
  it("take only the owner's own transfer from the chain the approved plan names", async () => {
    const { owner, a } = await account();
    const i = await openIntent(a.id, 5n * U);
    const p = await bridgePlan(i.id);
    await expect(intents.linkBridge(owner, a.id, i.id, p.id, transfer(g()))).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(intents.linkBridge(owner, a.id, i.id, p.id, null)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(intents.linkBridge(owner, a.id, i.id, p.id, transfer(owner, { direction: "sol_to_stellar" }))).rejects.toMatchObject({ code: "WRONG_DIRECTION" });
    await expect(intents.linkBridge(owner, a.id, i.id, randomUUID(), transfer(owner))).rejects.toMatchObject({ code: "PLAN_CLOSED" });
    await expect(intents.linkBridge(g(), a.id, i.id, p.id, transfer(owner))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const t = transfer(owner);
    await intents.linkBridge(owner, a.id, i.id, p.id, t);
    await intents.linkBridge(owner, a.id, i.id, p.id, t); // twice is once
    expect(await store.intentBridges(i.id)).toHaveLength(1);
  });

  it("record the arrival once, as a receipt under the plan, and hold it until it is deposited", async () => {
    const { owner, a } = await account();
    const i = await openIntent(a.id, 5n * U);
    const other = await openIntent(a.id, 1n * U);
    const p = await bridgePlan(i.id);
    const t = transfer(owner);
    await intents.linkBridge(owner, a.id, i.id, p.id, t);
    // In transit: only the plan's wallet leg is held; the bridged USDC is not on Stellar yet.
    expect((await store.planHolds("testnet", owner, a.id, other.id)).wallet).toBe(2n * U);
    let seen = t;
    const lookup = async () => seen;
    expect((await intents.bridges(owner, a.id, i.id, lookup))[0]).toMatchObject({ state: "ATTESTATION_PENDING", arrived: null });
    expect(await store.receipts(i.id)).toHaveLength(0);

    // Minted on Stellar: 3.000301 burned, 0.000301 fee, 3 arrived.
    seen = { ...t, state: "COMPLETE", mintTx: hex(), amount: "3000301", fee: "301" };
    for (let n = 0; n < 3; n++) expect((await intents.bridges(owner, a.id, i.id, lookup))[0]).toMatchObject({ state: "COMPLETE", arrived: "3" });
    const r = await store.receipts(i.id);
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: "bridge", amount: (3n * U).toString(), planId: p.id });
    // Now in the owner's wallet: held for this plan, so another intent's plan cannot count it.
    expect((await store.planHolds("testnet", owner, a.id, other.id)).wallet).toBe(5n * U);
    // Deposited: nothing left to hold.
    await store.addReceipt({ intentRow: i.id, kind: "deposit", txHash: hex(), amount: 5n * U, ledger: 1, by: "owner", planId: p.id });
    expect((await store.planHolds("testnet", owner, a.id, other.id)).wallet).toBe(0n);
  });
});
