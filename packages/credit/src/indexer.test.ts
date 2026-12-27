import { Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { decodeEvent } from "./indexer";

const C = "CCNICVW7G5PHXCCJWZUDYS3AWNPWZOLX375IRZO2EEPU5XK2WQF2PRHZ";
const ev = (name: string, topics: xdr.ScVal[], value: Record<string, unknown>) => ({
  id: "0001-1", ledger: 10, txHash: "ab".repeat(32), contractId: new Contract(C),
  topic: [xdr.ScVal.scvSymbol(name), ...topics], value: nativeToScVal(value),
});

describe("contract event decoding", () => {
  it("reads an intent event's name, intent id and fields", () => {
    const d = decodeEvent(ev("intent_funded", [nativeToScVal(7n, { type: "u64" })], { amount: 20_000_000n, deposited: true }))!;
    expect(d).toMatchObject({ contract: C, name: "intent_funded", intentId: 7n, ledger: 10 });
    expect(d.data).toMatchObject({ amount: 20_000_000n, deposited: true });
  });
  it("leaves the intent id empty for account events", () => {
    expect(decodeEvent(ev("grant_changed", [nativeToScVal(2, { type: "u32" })], { x: 1 }))).toMatchObject({ name: "grant_changed", intentId: null });
  });
  it("ignores events with no contract or topic", () => {
    expect(decodeEvent({ ...ev("deposit", [], {}), contractId: undefined })).toBeNull();
  });
});
