/** Proof that one person controls both wallets. Not issuer KYC, and it authorises no transaction. */
import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify as verifySignature } from "node:crypto";
import { getAddressEncoder, isAddress as isSolanaAddress, type Address as SolanaAddress } from "@solana/kit";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { getAddress, isAddress, verifyMessage, type Address, type Hex } from "viem";

const CHALLENGE_TTL = 5 * 60;
const SESSION_TTL = 60 * 60;

export interface Session { base: Address; stellar: string; exp: number; /** Linked later, optionally, with its own signature. */ solana?: string }
interface Pending { message: string; base: Address; stellar: string; exp: number }
interface PendingLink { message: string; base: Address; stellar: string; solana: string; origin: string; exp: number }

// DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow.
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");
/** Solana signMessage: a plain Ed25519 signature over the UTF-8 message bytes. */
export function verifySolanaMessage(solana: string, message: string, signature: Uint8Array): boolean {
  if (!isSolanaAddress(solana) || signature.length !== 64) return false;
  const raw = Buffer.from(getAddressEncoder().encode(solana as SolanaAddress));
  const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: "der", type: "spki" });
  return verifySignature(null, Buffer.from(message, "utf8"), key, signature);
}

/** In memory: single server process only. Moves to Postgres with the intent tables. */
export function createAuth(secret: Buffer = randomBytes(32), now = () => Math.floor(Date.now() / 1000)) {
  const pending = new Map<string, Pending>();
  const links = new Map<string, PendingLink>();
  const mac = (body: string) => createHmac("sha256", secret).update(body).digest("base64url");
  const issue = (session: Session) => {
    const body = Buffer.from(JSON.stringify(session)).toString("base64url");
    return `${body}.${mac(body)}`;
  };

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
      return issue({ base: entry.base, stellar: entry.stellar, exp: now() + SESSION_TTL });
    },

    /** Step one of linking a Solana wallet to an existing session. Bound to the session, origin and address. */
    linkChallenge(origin: string, session: Session, solana: string) {
      if (!isSolanaAddress(solana)) throw new Error("invalid Solana address");
      for (const [key, value] of links) if (value.exp <= now()) links.delete(key);
      if (links.size >= 1000) throw new Error("too many pending links, try again shortly");
      const nonce = randomBytes(16).toString("hex");
      const exp = Math.min(now() + CHALLENGE_TTL, session.exp);
      const message = [
        `${origin} asks you to link this Solana wallet to your Equora sign-in. This signs no transaction.`,
        `Solana (mainnet): ${solana}`,
        `Signed in with Base ${session.base} and Stellar ${session.stellar}`,
        `Nonce: ${nonce}`,
        `Expires: ${new Date(exp * 1000).toISOString()}`,
      ].join("\n");
      links.set(nonce, { message, base: session.base, stellar: session.stellar, solana, origin, exp });
      return { nonce, message };
    },

    /** The nonce is consumed by the first attempt. Returns a new session token that includes the Solana address. */
    linkVerify(nonce: string, signature: Uint8Array, session: Session, origin: string): string {
      const entry = links.get(nonce);
      links.delete(nonce);
      if (!entry || entry.exp <= now()) throw new Error("link expired, start again");
      if (entry.base !== session.base || entry.stellar !== session.stellar || entry.origin !== origin)
        throw new Error("this link was started by another sign-in");
      if (!verifySolanaMessage(entry.solana, entry.message, signature)) throw new Error("Solana signature does not match");
      return issue({ ...session, solana: entry.solana });
    },

    unlink(session: Session): string {
      const { solana: _, ...rest } = session;
      return issue(rest);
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

/** The Solana side of the same gate: the switch, plus the linked wallet must be PILOT_SOLANA_ADDRESS exactly. */
export function solanaWriteGate(solana: string | undefined, env: Record<string, string | undefined>): string | null {
  if (env.MAINNET_WRITE_ENABLED !== "true") return "Mainnet transactions are switched off on this deployment.";
  if (!solana) return "Link a Solana wallet first.";
  const pilot = env.PILOT_SOLANA_ADDRESS;
  if (!pilot || !isSolanaAddress(pilot) || pilot !== solana) return "This Solana wallet is not the pilot wallet.";
  return null;
}
