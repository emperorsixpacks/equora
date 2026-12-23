/** CCTP transfer state machine. Pure apart from the ports: it never creates a burn. */
import { pad, type Hex } from "viem";
import { assertIntent, decodeBurnMessage, decodeForwardHook, type BurnMessage } from "../../bridge/src/index";

export type Env = "testnet" | "mainnet";
export type Direction = "to_stellar" | "to_base";
export type State =
  | "BURN_PENDING" | "ATTESTATION_PENDING" | "ATTESTED" | "MINT_PENDING"
  | "COMPLETE" | "BURN_FAILED" | "BLOCKED";
export const TERMINAL: State[] = ["COMPLETE", "BURN_FAILED", "BLOCKED"];
export const MINT_TIMEOUT_MS = 10 * 60_000;

export interface Transfer {
  id: string;
  env: Env;
  direction: Direction;
  burnTx: string;
  baseAddress: `0x${string}`;
  stellarAddress: string;
  state: State;
  nonce: string | null;
  amount: string | null;
  fee: string | null;
  message: Hex | null;
  attestation: Hex | null;
  mintTx: string | null;
  mintSubmittedAt: Date | null;
  error: string | null;
  attempts: number;
}
export type Patch = Partial<Omit<Transfer, "id" | "env" | "direction" | "burnTx" | "baseAddress" | "stellarAddress" | "attempts">>;

export type TxStatus = "pending" | "success" | "failed";
export interface Attested { message: Hex; attestation: Hex }
export interface Ports {
  burnStatus(direction: Direction, hash: string): Promise<TxStatus>;
  /** Completed attestations only. */
  attestations(direction: Direction, burnTx: string): Promise<Attested[]>;
  isMinted(direction: Direction, nonce: string): Promise<boolean>;
  mintStatus(direction: Direction, hash: string): Promise<TxStatus>;
  /** Optional sponsor. Must call onHash and await it before broadcasting. */
  relay?(direction: Direction, attested: Attested, onHash: (hash: string) => Promise<void>): Promise<void>;
}

/** Protocol identities an attested message must carry, as 32-byte words. */
export interface Route {
  baseDomain: number; stellarDomain: number;
  baseMessenger: Hex; baseUsdc: Hex;
  stellarMessenger: Hex; stellarUsdc: Hex; forwarder: Hex;
}

/** Returns the decoded message only if it pays exactly this transfer's verified wallets. */
export function validate(t: Pick<Transfer, "direction" | "baseAddress" | "stellarAddress">, message: Hex, r: Route): BurnMessage {
  const m = decodeBurnMessage(message);
  if (t.direction === "to_stellar") {
    assertIntent(m, {
      sourceDomain: r.baseDomain, destinationDomain: r.stellarDomain,
      sender: r.baseMessenger, recipient: r.stellarMessenger, burnToken: r.baseUsdc,
      mintRecipient: r.forwarder, destinationCaller: r.forwarder,
    });
    if (decodeForwardHook(m.hookData) !== t.stellarAddress) throw new Error("attested Stellar recipient is a different account");
  } else {
    assertIntent(m, {
      sourceDomain: r.stellarDomain, destinationDomain: r.baseDomain,
      sender: r.stellarMessenger, recipient: r.baseMessenger, burnToken: r.stellarUsdc,
      mintRecipient: pad(t.baseAddress), destinationCaller: pad("0x00"),
    });
  }
  return m;
}

/** One idempotent step. `persist` saves a patch immediately, before anything is broadcast. */
export async function advance(
  t: Transfer, ports: Ports, route: Route, persist: (patch: Patch) => Promise<void>, now = Date.now(),
): Promise<Patch> {
  if (t.state === "BURN_PENDING" || t.state === "ATTESTATION_PENDING") {
    const found = await ports.attestations(t.direction, t.burnTx);
    if (!found.length) {
      const status = await ports.burnStatus(t.direction, t.burnTx);
      if (status === "failed") return { state: "BURN_FAILED", error: "the burn transaction failed; no funds left the source chain" };
      return { state: status === "success" ? "ATTESTATION_PENDING" : "BURN_PENDING", error: null };
    }
    let reason = "";
    for (const attested of found) {
      try {
        const m = validate(t, attested.message, route);
        return { state: "ATTESTED", ...attested, nonce: m.nonce, amount: String(m.amount), fee: String(m.feeExecuted), error: null };
      } catch (e) { reason = (e as Error).message; }
    }
    return { state: "BLOCKED", error: reason };
  }

  if (t.state !== "ATTESTED" && t.state !== "MINT_PENDING") return {};
  // The destination's nonce record is the only proof of completion, whoever submitted the mint.
  if (await ports.isMinted(t.direction, t.nonce!)) return { state: "COMPLETE", error: null };

  if (t.state === "ATTESTED") {
    if (!ports.relay) return {};
    await ports.relay(t.direction, { message: t.message!, attestation: t.attestation! }, (hash) =>
      persist({ state: "MINT_PENDING", mintTx: hash, mintSubmittedAt: new Date(now), error: null }));
    return {};
  }

  const status = await ports.mintStatus(t.direction, t.mintTx!);
  const retry = (error: string): Patch => ({ state: "ATTESTED", mintTx: null, mintSubmittedAt: null, error });
  if (status === "failed") return retry("the mint failed; retry with the same attestation");
  if (status === "pending" && now - (t.mintSubmittedAt?.getTime() ?? 0) > MINT_TIMEOUT_MS)
    return retry("the mint was not found on chain; retry with the same attestation");
  return {};
}
