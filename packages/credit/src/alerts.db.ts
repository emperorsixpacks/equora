/** Needs a disposable Postgres in TEST_DATABASE_URL (the same database the store tests use). */
import { randomBytes } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";
import { afterAll, describe, expect, it } from "vitest";
import { createCreditStore } from "./store";

const url = process.env.TEST_DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora_test";
const store = createCreditStore(url);
await store.migrate();
afterAll(() => store.close());

const account = async () => (await store.addAccount({
  env: "testnet", owner: StrKey.encodeEd25519PublicKey(randomBytes(32)), contract: StrKey.encodeContract(randomBytes(32)), name: "alerts", deployTx: randomBytes(32).toString("hex"),
}))!;
const shortfall = { key: "shortfall:i1:3", kind: "shortfall", severity: "warning" as const, title: "3 USDC short", detail: "due soon" };
const blocked = { key: "blocked:o1:GRANT_REVOKED", kind: "blocked", severity: "danger" as const, title: "cannot be paid", detail: "grant revoked" };

describe("agent alerts", () => {
  it("raise once per key however often a run repeats them", async () => {
    const a = await account();
    for (let i = 0; i < 4; i++) await store.syncAlerts(a.id, [shortfall]);
    const rows = await store.alerts(a.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key: shortfall.key, seen: 1, resolvedAt: null });
  });
  it("resolve when the condition clears and reopen, counted, when it returns", async () => {
    const a = await account();
    await store.syncAlerts(a.id, [shortfall, blocked]);
    await store.syncAlerts(a.id, [blocked]);
    let rows = await store.alerts(a.id);
    expect(rows.find((x) => x.key === shortfall.key)!.resolvedAt).not.toBeNull();
    expect(rows.find((x) => x.key === blocked.key)!.resolvedAt).toBeNull();
    await store.syncAlerts(a.id, [shortfall, blocked]);
    rows = await store.alerts(a.id);
    expect(rows.find((x) => x.key === shortfall.key)).toMatchObject({ resolvedAt: null, seen: 2 });
    expect(rows).toHaveLength(2);
  });
  it("keep accounts apart", async () => {
    const [a, b] = [await account(), await account()];
    await store.syncAlerts(a.id, [shortfall]);
    await store.syncAlerts(b.id, []);
    expect((await store.alerts(a.id))[0]!.resolvedAt).toBeNull();
    expect(await store.alerts(b.id)).toEqual([]);
  });
});
