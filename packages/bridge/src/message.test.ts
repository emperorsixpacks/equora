import { describe, expect, it } from "vitest";
import { assertIntent, decodeBurnMessage } from "./index";

const u32 = (n: number) => n.toString(16).padStart(8, "0");
const word = (n: bigint) => n.toString(16).padStart(64, "0");
// version, src, dst | nonce, sender, recipient, destinationCaller | finality x2 |
// body version | burnToken, mintRecipient, amount, messageSender, maxFee, feeExecuted, expiration | hook
const message = `0x${u32(1)}${u32(6)}${u32(27)}${[1n, 2n, 3n, 4n].map(word).join("")}${u32(2000)}${u32(2000)}${u32(1)}${[5n, 6n, 1_000_000n, 7n, 0n, 0n, 0n].map(word).join("")}abcd` as const;

describe("attested message", () => {
  const m = decodeBurnMessage(message);
  it("decodes every field at its offset", () => {
    expect(m).toMatchObject({ sourceDomain: 6, destinationDomain: 27, amount: 1_000_000n, minFinality: 2000, hookData: "0xabcd" });
    expect(BigInt(m.mintRecipient)).toBe(6n);
    expect(BigInt(m.destinationCaller)).toBe(4n);
  });
  it("rejects a changed beneficiary and truncated input", () => {
    expect(() => assertIntent(m, { amount: 1_000_000n, mintRecipient: `0x${word(9n)}` })).toThrow(/mintRecipient/);
    expect(() => decodeBurnMessage("0x00")).toThrow(/short/);
  });
});
