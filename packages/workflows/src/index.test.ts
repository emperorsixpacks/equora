import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { createChains } from "../../bridge/src/chains";
import { advance, MINT_TIMEOUT_MS, validate, type Patch, type Ports, type Transfer } from "./index";

// Real attested messages from the public testnet round trip.
const evidence = JSON.parse(readFileSync("evidence/testnet-roundtrip.json", "utf8"));
const { route } = createChains("testnet");
const owner = { baseAddress: evidence.base, stellarAddress: evidence.stellar, solanaAddress: null, solanaTokenAccount: null } as const;
const transfer = (over: Partial<Transfer> = {}): Transfer => ({
  id: "t", env: "testnet", direction: "to_stellar", burnTx: evidence.burnBase, ...owner, state: "BURN_PENDING",
  nonce: null, amount: null, fee: null, message: null, attestation: null, mintTx: null, mintSubmittedAt: null, error: null, attempts: 0, ...over,
});
const fake = (over: Partial<Ports> = {}): Ports => ({
  burnStatus: async () => "success", attestations: async () => [], isMinted: async () => false, mintStatus: async () => "pending", ...over,
});
const step = async (t: Transfer, ports: Ports, now?: number) => {
  const persisted: Patch[] = [];
  return { patch: await advance(t, ports, route, async (p) => void persisted.push(p), now), persisted };
};

describe("validate", () => {
  it("accepts both real messages for their owner", () => {
    expect(validate({ direction: "to_stellar", ...owner }, evidence.inbound.message, route).amount).toBe(1_000_000n);
    expect(validate({ direction: "to_base", ...owner }, evidence.outbound.message, route).amount).toBe(1_000_000n);
  });
  it("rejects another beneficiary or direction", () => {
    const stranger = { baseAddress: "0x000000000000000000000000000000000000dEaD", stellarAddress: Keypair.random().publicKey() } as const;
    expect(() => validate({ direction: "to_stellar", ...stranger }, evidence.inbound.message, route)).toThrow(/different account/);
    expect(() => validate({ direction: "to_base", ...stranger }, evidence.outbound.message, route)).toThrow(/mintRecipient/);
    expect(() => validate({ direction: "to_base", ...owner }, evidence.inbound.message, route)).toThrow(/sourceDomain/);
  });
});

describe("advance", () => {
  const inbound = async () => [evidence.inbound];

  it("waits for the burn, then the attestation", async () => {
    expect((await step(transfer(), fake({ burnStatus: async () => "pending" }))).patch.state).toBe("BURN_PENDING");
    expect((await step(transfer(), fake())).patch.state).toBe("ATTESTATION_PENDING");
    expect((await step(transfer(), fake({ burnStatus: async () => "failed" }))).patch.state).toBe("BURN_FAILED");
  });
  it("records a validated attestation and blocks a mismatched one", async () => {
    expect((await step(transfer(), fake({ attestations: inbound }))).patch).toMatchObject({ state: "ATTESTED", amount: "1000000", nonce: evidence.inbound.nonce });
    const other = transfer({ stellarAddress: Keypair.random().publicKey() });
    expect((await step(other, fake({ attestations: inbound }))).patch.state).toBe("BLOCKED");
  });

  const attested = { state: "ATTESTED", nonce: "0x01", message: "0x", attestation: "0x" } as const;
  it("completes when the destination consumed the nonce, without relaying again", async () => {
    let relayed = 0;
    const ports = fake({ isMinted: async () => true, relay: async () => void relayed++ });
    expect((await step(transfer(attested), ports)).patch.state).toBe("COMPLETE");
    expect(relayed).toBe(0);
  });
  it("waits for the owner without a relayer, and saves the hash before a relayed broadcast", async () => {
    expect((await step(transfer(attested), fake())).patch).toEqual({});
    const order: string[] = [];
    await advance(transfer(attested), fake({ relay: async (_d, _a, onHash) => { await onHash("abc"); order.push("broadcast"); } }), route,
      async (p) => void order.push(`saved ${p.state}`));
    expect(order).toEqual(["saved MINT_PENDING", "broadcast"]);
  });
  it("returns a failed or vanished mint to ATTESTED with the same message", async () => {
    const pending = transfer({ ...attested, state: "MINT_PENDING", mintTx: "h", mintSubmittedAt: new Date(0) });
    expect((await step(pending, fake(), 1000)).patch).toEqual({});
    expect((await step(pending, fake(), MINT_TIMEOUT_MS + 1)).patch.state).toBe("ATTESTED");
    expect((await step(pending, fake({ mintStatus: async () => "failed" }), 1000)).patch.state).toBe("ATTESTED");
  });
});
