import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { contractIdBytes32, decodeForwardHook, encodeForwardHook, splitForBridge, toStellarUnits } from "./index";

// All-zero key: a fixed vector checked byte by byte against Circle's documented layout.
const G = StrKey.encodeEd25519PublicKey(Buffer.alloc(32));

describe("forwarder hook", () => {
  it("matches the golden vector", () => {
    const expected = "0x" + "00".repeat(24) + "00000000" + "00000038" + Buffer.from(G).toString("hex");
    expect(encodeForwardHook(G)).toBe(expected);
    expect(decodeForwardHook(encodeForwardHook(G))).toBe(G);
  });
  it("rejects non-G recipients", () => {
    const C = StrKey.encodeContract(Buffer.alloc(32));
    expect(() => encodeForwardHook(C)).toThrow();
    expect(() => encodeForwardHook(Keypair.random().secret())).toThrow();
  });
  it("rejects malformed header, version and length", () => {
    const h = encodeForwardHook(G).slice(2);
    const at = (i: number, v: string) => `0x${h.slice(0, i * 2)}${v}${h.slice(i * 2 + 2)}` as `0x${string}`;
    expect(() => decodeForwardHook(at(0, "01"))).toThrow(/header/);
    expect(() => decodeForwardHook(at(27, "01"))).toThrow(/version/);
    expect(() => decodeForwardHook(at(31, "37"))).toThrow(/length/);
  });
  it("only accepts contract ids as bytes32", () => {
    expect(contractIdBytes32(StrKey.encodeContract(Buffer.alloc(32, 7)))).toBe("0x" + "07".repeat(32));
    expect(() => contractIdBytes32(G)).toThrow();
  });
});

describe("decimals", () => {
  it("never truncates silently", () => {
    expect(toStellarUnits(1_000_000n)).toBe(10_000_000n);
    expect(splitForBridge(10_000_009n)).toEqual({ burnStellarUnits: 10_000_000n, cctpUnits: 1_000_000n, dust: 9n });
  });
});
