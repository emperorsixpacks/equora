import {
  AccountRole, address, appendTransactionMessageInstructions, blockhash, compileTransaction, createNoopSigner, createTransactionMessage,
  getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, type Instruction,
} from "@solana/kit";
import { describe, expect, it } from "vitest";
import { checkInstructions, createPreparedStore } from "./kamino-tx";

const OWNER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const OTHER = "Fwf1aNamkoUgTKR6CuDUKThYznKgXFRMnpLH3CRfZsnR";
const ix = (program: string, data: number[] = [], accounts: { address: string; role: AccountRole }[] = []): Instruction =>
  ({ programAddress: address(program), data: new Uint8Array(data), accounts: accounts.map((a) => ({ address: address(a.address), role: a.role })) });

const KLEND = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

describe("Kamino instruction allowlist", () => {
  it("accepts the shape the SDK builds and names the programs", () => {
    expect(checkInstructions([
      ix("ComputeBudget111111111111111111111111111111", [2, 0, 0, 0, 0]),
      ix(ATA, [1], [{ address: OWNER, role: AccountRole.WRITABLE_SIGNER }]),
      ix(KLEND, [9], [{ address: OWNER, role: AccountRole.WRITABLE_SIGNER }, { address: OTHER, role: AccountRole.WRITABLE }]),
    ], OWNER)).toEqual(["Compute budget", "Associated token account", "Kamino Lend"]);
  });
  it("refuses token transfers or approvals outside Kamino, on either token program", () => {
    expect(() => checkInstructions([ix("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", [3])], OWNER)).toThrow(/moves tokens/);
    expect(() => checkInstructions([ix("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", [4])], OWNER)).toThrow(/moves tokens/);
  });
  it("refuses SOL transfers, unknown programs and non-idempotent ATA calls", () => {
    expect(() => checkInstructions([ix("11111111111111111111111111111111", [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0])], OWNER)).toThrow(/transfers SOL/);
    expect(() => checkInstructions([ix("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", [1])], OWNER)).toThrow(/unexpected program/);
    expect(() => checkInstructions([ix(ATA, [0])], OWNER)).toThrow(/token account instruction/);
  });
  it("refuses any signer other than the owner", () => {
    expect(() => checkInstructions([ix(KLEND, [9], [{ address: OTHER, role: AccountRole.READONLY_SIGNER }])], OWNER)).toThrow(/other than the owner/);
  });
});

describe("createPreparedStore", () => {
  const wire = (data: number) => getBase64EncodedWireTransaction(compileTransaction(pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(address(OWNER)), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k"), lastValidBlockHeight: 1n }, m),
    (m) => appendTransactionMessageInstructions([ix(KLEND, [data], [{ address: OWNER, role: AccountRole.WRITABLE_SIGNER }])], m),
  )));

  it("relays only the exact prepared message, for the same owner, once", () => {
    const store = createPreparedStore();
    const tx = wire(7);
    store.remember(tx, OWNER);
    expect(store.take(wire(8), OWNER)).toBeNull(); // a changed instruction
    expect(store.take(tx, OTHER)).toBeNull(); // someone else's session
    expect(store.take(tx, OWNER)).not.toBeNull();
    expect(store.take(tx, OWNER)).toBeNull(); // used up
  });

  it("forgets messages after the time limit", () => {
    let t = 0;
    const store = createPreparedStore(1000, () => t);
    const tx = wire(7);
    store.remember(tx, OWNER);
    t = 1001;
    expect(store.take(tx, OWNER)).toBeNull();
  });

  it("throws on bytes that are not a transaction", () => {
    expect(() => createPreparedStore().take(Buffer.from("nonsense").toString("base64"), OWNER)).toThrow();
  });
});
