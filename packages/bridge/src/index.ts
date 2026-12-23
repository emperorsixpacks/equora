import { StrKey } from "@stellar/stellar-sdk";

/** 32-byte form of a Stellar contract id; used for BOTH mintRecipient and destinationCaller. */
export function contractIdBytes32(contract: string): `0x${string}` {
  if (!StrKey.isValidContract(contract)) throw new Error("expected a Stellar C-address");
  return `0x${Buffer.from(StrKey.decodeContract(contract)).toString("hex")}`;
}

/**
 * CctpForwarder hook data: 24 zero bytes, u32be version 0, u32be length, UTF-8 strkey.
 * P0 delivers to G-addresses only. A wrong payload can strand funds permanently.
 */
export function encodeForwardHook(recipient: string): `0x${string}` {
  if (!StrKey.isValidEd25519PublicKey(recipient)) throw new Error("recipient must be a Stellar G-address");
  const body = Buffer.from(recipient, "utf8");
  const header = Buffer.alloc(32);
  header.writeUInt32BE(body.length, 28);
  return `0x${Buffer.concat([header, body]).toString("hex")}`;
}

export function decodeForwardHook(hook: `0x${string}`): string {
  const b = Buffer.from(hook.slice(2), "hex");
  if (b.length < 32 || !b.subarray(0, 24).every((x) => x === 0)) throw new Error("malformed hook header");
  if (b.readUInt32BE(24) !== 0) throw new Error("unsupported hook version");
  const length = b.readUInt32BE(28);
  if (length !== b.length - 32) throw new Error("hook length mismatch");
  const recipient = b.subarray(32).toString("utf8");
  if (!StrKey.isValidEd25519PublicKey(recipient)) throw new Error("recipient must be a Stellar G-address");
  return recipient;
}

/** CCTP amounts and Base USDC use 6 decimals; Stellar USDC uses 7. */
export const toStellarUnits = (cctpUnits: bigint) => cctpUnits * 10n;

/** Splits a Stellar amount into what can be bridged and the dust that stays behind. */
export function splitForBridge(stellarUnits: bigint) {
  if (stellarUnits < 0n) throw new Error("negative amount");
  const dust = stellarUnits % 10n;
  return { burnStellarUnits: stellarUnits - dust, cctpUnits: stellarUnits / 10n, dust };
}

/** Decodes a CCTP V2 message (header + burn body) so it can be checked before minting. */
export function decodeBurnMessage(message: `0x${string}`) {
  const b = Buffer.from(message.slice(2), "hex");
  if (b.length < 376) throw new Error("message too short");
  const u32 = (o: number) => b.readUInt32BE(o);
  const word = (o: number) => `0x${b.subarray(o, o + 32).toString("hex")}` as `0x${string}`;
  const uint = (o: number) => BigInt(word(o));
  if (u32(0) !== 1 || u32(148) !== 1) throw new Error("not a CCTP V2 message");
  return {
    sourceDomain: u32(4), destinationDomain: u32(8), nonce: word(12), sender: word(44), recipient: word(76),
    destinationCaller: word(108), minFinality: u32(140), finalityExecuted: u32(144),
    burnToken: word(152), mintRecipient: word(184), amount: uint(216), messageSender: word(248),
    maxFee: uint(280), feeExecuted: uint(312), hookData: `0x${b.subarray(376).toString("hex")}` as `0x${string}`,
  };
}

export type BurnMessage = ReturnType<typeof decodeBurnMessage>;

/** Throws on the first field that differs from the user's intent. */
export function assertIntent(message: BurnMessage, expected: Partial<BurnMessage>) {
  for (const [key, want] of Object.entries(expected)) {
    const got = message[key as keyof BurnMessage];
    const same = typeof got === "string" ? got.toLowerCase() === String(want).toLowerCase() : got === want;
    if (!same) throw new Error(`attested ${key} is ${got}, expected ${want}`);
  }
}
