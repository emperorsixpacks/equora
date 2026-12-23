/** Needs a disposable Postgres in TEST_DATABASE_URL. Drops the transfer tables. */
import { readFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { tick } from "../../../apps/worker/src/run";
import { createChains } from "../../bridge/src/chains";
import type { Ports } from "../../workflows/src/index";
import { createStore, LeaseLost } from "./index";

const url = process.env.TEST_DATABASE_URL ?? "postgres://equora:equora@127.0.0.1:5439/equora_test";
const admin = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, "/postgres") });
await admin.connect();
await admin.query(`CREATE DATABASE ${url.split("/").pop()}`).catch((e) => { if (e.code !== "42P04") throw e; });
await admin.end();

const store = createStore(url);
const sql = new pg.Client({ connectionString: url });
await sql.connect();
const evidence = JSON.parse(readFileSync("evidence/testnet-roundtrip.json", "utf8"));
const { route } = createChains("testnet");
const mine = { env: "testnet", direction: "to_stellar", burnTx: evidence.burnBase, baseAddress: evidence.base, stellarAddress: evidence.stellar } as const;
const ports = (over: Partial<Ports> = {}): Ports => ({
  burnStatus: async () => "success", attestations: async () => [evidence.inbound], isMinted: async () => false, mintStatus: async () => "pending", ...over,
});
const quiet = () => {};
const due = () => sql.query("UPDATE transfers SET run_after = now()");

beforeEach(async () => { await sql.query("DROP TABLE IF EXISTS transfer_events, transfers"); await store.migrate(); });
afterAll(async () => { await store.close(); await sql.end(); });

describe("store", () => {
  it("registers a burn once", async () => {
    const [a, b] = await Promise.all([store.register(mine), store.register(mine)]);
    expect(a.id).toBe(b.id);
    expect(await store.list("testnet", mine.baseAddress, mine.stellarAddress)).toHaveLength(1);
  });
  it("gives a row to only one of many concurrent workers", async () => {
    await store.register(mine);
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claim("testnet")));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });
  it("recovers after a crash and refuses the dead worker's late write", async () => {
    await store.register(mine);
    const dead = (await store.claim("testnet", 1))!;
    expect(await store.claim("testnet")).toBeNull();
    await new Promise((r) => setTimeout(r, 1100));
    expect((await store.claim("testnet"))!.transfer.id).toBe(dead.transfer.id);
    await expect(store.save(dead, { state: "COMPLETE" })).rejects.toThrow(LeaseLost);
  });
  it("drives a transfer to completion and keeps an audit trail", async () => {
    const { id } = await store.register(mine);
    await tick(store, "testnet", ports(), route, quiet);
    await due();
    await tick(store, "testnet", ports({ isMinted: async () => true }), route, quiet);
    expect((await store.events(id)).map((e) => e.state)).toEqual(["ATTESTED", "COMPLETE"]);
    await due();
    expect(await store.claim("testnet")).toBeNull();
  });
  it("keeps the state when a read fails", async () => {
    const { id } = await store.register(mine);
    await tick(store, "testnet", ports({ attestations: async () => { throw new Error("iris down"); } }), route, quiet);
    expect(await store.get(id, "testnet", mine.baseAddress, mine.stellarAddress)).toMatchObject({ state: "BURN_PENDING", error: "iris down" });
  });
  it("cannot be blocked by a stranger registering the same hash first", async () => {
    const squatter = await store.register({ ...mine, baseAddress: "0x000000000000000000000000000000000000dEaD", stellarAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" });
    const real = await store.register(mine);
    for (let i = 0; i < 2; i++) await tick(store, "testnet", ports(), route, quiet);
    expect(await store.get(squatter.id, "testnet", squatter.baseAddress, squatter.stellarAddress)).toMatchObject({ state: "BLOCKED", nonce: null });
    expect(await store.get(real.id, "testnet", mine.baseAddress, mine.stellarAddress)).toMatchObject({ state: "ATTESTED" });
  });
  it("tracks one attested nonce only once", async () => {
    await store.register(mine);
    const again = await store.register({ ...mine, burnTx: `${mine.burnTx}00` });
    for (let i = 0; i < 2; i++) await tick(store, "testnet", ports(), route, quiet);
    const states = (await store.list("testnet", mine.baseAddress, mine.stellarAddress)).map((t) => t.state).sort();
    expect(states).toEqual(["ATTESTED", "BLOCKED"]);
    expect(again.id).toBeDefined();
  });
  it("lets the owner's mint report override a worker mid-step", async () => {
    const { id } = await store.register(mine);
    await tick(store, "testnet", ports(), route, quiet);
    await due();
    const stale = (await store.claim("testnet"))!;
    expect(await store.mintSubmitted(id, "abc")).toBe(true);
    await expect(store.save(stale, { error: "late" })).rejects.toThrow(LeaseLost);
  });
});
