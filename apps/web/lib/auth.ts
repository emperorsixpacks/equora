/** Proof that one person controls both wallets. Not issuer KYC, and it authorises no transaction. */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";

const CHALLENGE_TTL = 5 * 60;
const SESSION_TTL = 60 * 60;

export interface Session { base: Address; stellar: string; exp: number }
interface Pending { message: string; base: Address; stellar: string; exp: number }

/** In memory: single server process only. Moves to Postgres with the intent tables. */
export function createAuth(secret: Buffer = randomBytes(32), now = () => Math.floor(Date.now() / 1000)) {
  const pending = new Map<string, Pending>();
  const mac = (body: string) => createHmac("sha256", secret).update(body).digest("base64url");

  return {
    challenge(origin: string, base: string, stellar: string) {
      if (!isAddress(base)) throw new Error("invalid Base address");
      if (!StrKey.isValidEd25519PublicKey(stellar)) throw new Error("invalid Stellar address");
      for (const [key, value] of pending) if (value.exp <= now()) pending.delete(key);
      if (pending.size >= 1000) throw new Error("too many pending sign-ins, try again shortly");
      const nonce = randomBytes(16).toString("hex");
      const exp = now() + CHALLENGE_TTL;
      const message = [
        `${origin} asks you to prove you control both wallets. This signs no transaction.`,
        `Base (chain 8453): ${getAddress(base)}`,
        `Stellar (public network): ${stellar}`,
        `Nonce: ${nonce}`,
        `Expires: ${new Date(exp * 1000).toISOString()}`,
      ].join("\n");
      pending.set(nonce, { message, base: getAddress(base), stellar, exp });
      return { nonce, message };
    },

    /** The nonce is consumed by the first attempt, successful or not. */
    async verify(nonce: string, baseSignature: Hex, stellarSignature: string): Promise<string> {
      const entry = pending.get(nonce);
      pending.delete(nonce);
      if (!entry || entry.exp <= now()) throw new Error("sign-in expired, start again");
      if (!(await verifyMessage({ address: entry.base, message: entry.message, signature: baseSignature })))
        throw new Error("Base signature does not match");
      // SEP-53: wallets sign the hash of a prefixed message.
      const digest = createHash("sha256").update(`Stellar Signed Message:\n${entry.message}`).digest();
      if (!Keypair.fromPublicKey(entry.stellar).verify(digest, Buffer.from(stellarSignature, "base64")))
        throw new Error("Stellar signature does not match");
      const session: Session = { base: entry.base, stellar: entry.stellar, exp: now() + SESSION_TTL };
      const body = Buffer.from(JSON.stringify(session)).toString("base64url");
      return `${body}.${mac(body)}`;
    },

    session(token: string | undefined): Session | null {
      const [body, signature] = token?.split(".") ?? [];
      if (!body || !signature) return null;
      const expected = Buffer.from(mac(body));
      const got = Buffer.from(signature);
      if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null;
      const session = JSON.parse(Buffer.from(body, "base64url").toString()) as Session;
      return session.exp > now() ? session : null;
    },
  };
}

/** Mainnet call preparation is off unless both switches name this exact wallet. */
export function writeGate(base: Address, env: Record<string, string | undefined>): string | null {
  if (env.MAINNET_WRITE_ENABLED !== "true") return "Mainnet transactions are switched off on this deployment.";
  const pilot = env.PILOT_BASE_ADDRESS;
  if (!pilot || !isAddress(pilot) || getAddress(pilot) !== getAddress(base))
    return "This wallet is not the pilot wallet.";
  return null;
}
