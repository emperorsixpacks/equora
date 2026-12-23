import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { createAuth, writeGate } from "./auth";

const evm = privateKeyToAccount(generatePrivateKey());
const stellar = Keypair.random();
const sep53 = (message: string, key = stellar) =>
  Buffer.from(key.sign(createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest())).toString("base64");

async function signed(auth: ReturnType<typeof createAuth>, key = stellar) {
  const c = auth.challenge("http://localhost:3000", evm.address, stellar.publicKey());
  return [c.nonce, await evm.signMessage({ message: c.message }), sep53(c.message, key)] as const;
}

describe("wallet ownership", () => {
  it("issues a session for two valid signatures, once", async () => {
    const auth = createAuth();
    const args = await signed(auth);
    const token = await auth.verify(...args);
    expect(auth.session(token)).toMatchObject({ base: evm.address, stellar: stellar.publicKey() });
    await expect(auth.verify(...args)).rejects.toThrow(/expired/);
  });
  it("rejects the wrong signer on either chain", async () => {
    const auth = createAuth();
    await expect(auth.verify(...(await signed(auth, Keypair.random())))).rejects.toThrow(/Stellar/);
    const [nonce, , sig] = await signed(auth);
    const other = privateKeyToAccount(generatePrivateKey());
    await expect(auth.verify(nonce, await other.signMessage({ message: "x" }), sig)).rejects.toThrow(/Base/);
  });
  it("expires challenges and sessions and rejects tampering", async () => {
    let time = 1000;
    const auth = createAuth(Buffer.alloc(32), () => time);
    const late = await signed(auth);
    time += 301;
    await expect(auth.verify(...late)).rejects.toThrow(/expired/);
    const token = await auth.verify(...(await signed(auth)));
    expect(auth.session(`x${token}`)).toBeNull();
    expect(createAuth().session(token)).toBeNull();
    time += 3601;
    expect(auth.session(token)).toBeNull();
  });
});

describe("write gate", () => {
  it("stays closed unless enabled for this wallet", () => {
    expect(writeGate(evm.address, {})).toMatch(/switched off/);
    expect(writeGate(evm.address, { MAINNET_WRITE_ENABLED: "true" })).toMatch(/pilot/);
    expect(writeGate(evm.address, { MAINNET_WRITE_ENABLED: "TRUE", PILOT_BASE_ADDRESS: evm.address })).toMatch(/off/);
    expect(writeGate(evm.address, { MAINNET_WRITE_ENABLED: "true", PILOT_BASE_ADDRESS: evm.address })).toBeNull();
  });
});
