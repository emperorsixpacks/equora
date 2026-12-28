import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import { authSecret, createAuth, solanaWriteGate, writeGate } from "./auth";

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

describe("across server instances", () => {
  it("accepts a challenge and a session from another instance with the same key, and nothing forged", async () => {
    const key = authSecret({ SIGNER_ENCRYPTION_KEY: "k".repeat(64) });
    const a = createAuth(key), b = createAuth(key);
    const args = await signed(a);
    const token = await b.verify(...args);
    expect(a.session(token)).toMatchObject({ base: evm.address, stellar: stellar.publicKey() });
    await expect(b.verify(...args)).rejects.toThrow(/expired/);
    const [nonce, ...sigs] = await signed(a);
    await expect(b.verify(`${nonce.split(".")[0]}.${"A".repeat(43)}`, ...sigs)).rejects.toThrow(/expired/);
    expect(createAuth(authSecret({ SIGNER_ENCRYPTION_KEY: "j".repeat(64) })).session(token)).toBeNull();
  });
  it("derives one stable key per deployment, never the signer key itself", () => {
    const env = { SIGNER_ENCRYPTION_KEY: "k".repeat(64) };
    expect(authSecret(env).equals(authSecret(env))).toBe(true);
    expect(authSecret(env).toString("hex")).not.toContain(env.SIGNER_ENCRYPTION_KEY.slice(0, 16));
    expect(authSecret({ ...env, SESSION_SECRET: "s" }).equals(authSecret(env))).toBe(false);
    expect(authSecret({}).equals(authSecret({}))).toBe(false);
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

describe("Solana link", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { getAddressDecoder } = await import("@solana/kit");
  const { verifySolanaMessage } = await import("./auth");
  const solanaKey = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    return { address: getAddressDecoder().decode(raw) as string, sign: (m: string) => new Uint8Array(sign(null, Buffer.from(m, "utf8"), privateKey)) };
  };
  const ORIGIN = "http://localhost:3000";
  async function signedIn(auth: ReturnType<typeof createAuth>) {
    return auth.session(await auth.verify(...(await signed(auth))))!;
  }

  it("verifies a plain Ed25519 signature over the message bytes, and nothing else", () => {
    const k = solanaKey();
    expect(verifySolanaMessage(k.address, "hello", k.sign("hello"))).toBe(true);
    expect(verifySolanaMessage(k.address, "hello!", k.sign("hello"))).toBe(false);
    expect(verifySolanaMessage(solanaKey().address, "hello", k.sign("hello"))).toBe(false);
    expect(verifySolanaMessage("not-an-address", "hello", k.sign("hello"))).toBe(false);
    expect(verifySolanaMessage(k.address, "hello", new Uint8Array(10))).toBe(false);
  });

  it("adds the Solana address to the session for a valid signature, once", async () => {
    const auth = createAuth();
    const session = await signedIn(auth);
    const k = solanaKey();
    const c = auth.linkChallenge(ORIGIN, session, k.address);
    expect(c.message).toContain(k.address);
    expect(c.message).toContain(session.base);
    const token = auth.linkVerify(c.nonce, k.sign(c.message), session, ORIGIN);
    expect(auth.session(token)).toMatchObject({ base: session.base, stellar: session.stellar, solana: k.address, exp: session.exp });
    expect(() => auth.linkVerify(c.nonce, k.sign(c.message), session, ORIGIN)).toThrow(/expired/);
    expect(auth.session(auth.unlink(auth.session(token)!))!.solana).toBeUndefined();
  });

  it("rejects another signer, another session and another origin", async () => {
    const auth = createAuth();
    const session = await signedIn(auth);
    const k = solanaKey();
    let c = auth.linkChallenge(ORIGIN, session, k.address);
    expect(() => auth.linkVerify(c.nonce, solanaKey().sign(c.message), session, ORIGIN)).toThrow(/does not match/);
    c = auth.linkChallenge(ORIGIN, session, k.address);
    expect(() => auth.linkVerify(c.nonce, k.sign(c.message), { ...session, base: privateKeyToAccount(generatePrivateKey()).address }, ORIGIN)).toThrow(/another sign-in/);
    c = auth.linkChallenge(ORIGIN, session, k.address);
    expect(() => auth.linkVerify(c.nonce, k.sign(c.message), session, "https://evil.example")).toThrow(/another sign-in/);
    expect(() => auth.linkChallenge(ORIGIN, session, "0x1234")).toThrow(/invalid Solana/);
  });
});

describe("solanaWriteGate", () => {
  const pilot = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
  const other = "5wJeMrUYECGq41fxRESKALVcHnNX26TAWy4W98yULsua";
  it("needs the switch, a linked wallet and the exact pilot address", () => {
    expect(solanaWriteGate(pilot, { PILOT_SOLANA_ADDRESS: pilot })).toMatch(/switched off/);
    expect(solanaWriteGate(undefined, { MAINNET_WRITE_ENABLED: "true", PILOT_SOLANA_ADDRESS: pilot })).toMatch(/Link/);
    expect(solanaWriteGate(other, { MAINNET_WRITE_ENABLED: "true", PILOT_SOLANA_ADDRESS: pilot })).toMatch(/pilot/);
    expect(solanaWriteGate(pilot, { MAINNET_WRITE_ENABLED: "true" })).toMatch(/pilot/);
    expect(solanaWriteGate(pilot, { MAINNET_WRITE_ENABLED: "true", PILOT_SOLANA_ADDRESS: pilot })).toBeNull();
  });
});
