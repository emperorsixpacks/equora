/**
 * Kamino K-Lend transactions (plan V2 §6 "Kamino lifecycle"): standard Vanilla obligation only, never
 * Multiply. Builds an UNSIGNED v0 transaction with the official SDK and a no-op signer, checks every
 * top-level instruction against an allowlist, and simulates it for the actual owner. The server never
 * signs: the owner's wallet does, after the app shows what the transaction does.
 */
import {
  address, appendTransactionMessageInstructions, compileTransaction, compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner, createTransactionMessage, fetchAddressesForLookupTables, getBase64EncodedWireTransaction, getTransactionDecoder, pipe,
  setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash,
  type Address, type Instruction, type Rpc, type SolanaRpcApi,
} from "@solana/kit";
import { getCurrentLedgerInstant, KaminoAction, KaminoMarket, PROGRAM_ID, VanillaObligation } from "@kamino-finance/klend-sdk";
import { createHash } from "node:crypto";
import type { KaminoRoute } from "../../config/src/markets";

export type KaminoActionKind = "deposit" | "borrow" | "repay" | "withdraw";

/** The xStocks market's address lookup table, published in Kamino's market metadata. */
export const XSTOCKS_LOOKUP_TABLE = "8ofreL6hKfEet1DnhHVGvCTnSdz4pg85PpbuCUHnEcKm";

/** Programs a lending transaction may call at the top level. Anything else is refused before signing. */
export const ALLOWED_PROGRAMS: Record<string, string> = {
  ComputeBudget111111111111111111111111111111: "Compute budget",
  KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD: "Kamino Lend",
  ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL: "Associated token account",
  FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr: "Kamino Farms",
  HFn8GnPADiny6XqUoWE8uRPPxb29ikn4yTuPa9MF2fWJ: "Kamino Scope oracle",
  "11111111111111111111111111111111": "System",
};
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const ATA_CREATE_IDEMPOTENT = 1;
const SYSTEM_TRANSFER = 2;

/**
 * Refuses anything a lending action should not contain at the top level: token transfers or approvals
 * (Kamino moves tokens itself by CPI), lamport transfers, unknown programs, and ATA calls other than
 * idempotent creation. Returns the human-readable program list for the preview.
 */
export function checkInstructions(ixs: readonly Instruction[], owner: string): string[] {
  const seen: string[] = [];
  for (const ix of ixs) {
    const p = ix.programAddress as string;
    if (TOKEN_PROGRAMS.has(p)) throw new Error("refused: the transaction moves tokens outside Kamino");
    const name = ALLOWED_PROGRAMS[p];
    if (!name) throw new Error(`refused: unexpected program ${p}`);
    const data = ix.data ?? new Uint8Array();
    if (p === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" && data[0] !== ATA_CREATE_IDEMPOTENT)
      throw new Error("refused: unexpected token account instruction");
    if (p === "11111111111111111111111111111111" && data.length >= 4 && new DataView(data.buffer, data.byteOffset).getUint32(0, true) === SYSTEM_TRANSFER)
      throw new Error("refused: the transaction transfers SOL");
    // Every signer must be the owner: a hidden second signer could authorise something else.
    // AccountRole: 2 = read-only signer, 3 = writable signer.
    for (const a of ix.accounts ?? []) if ((a.role & 2) !== 0 && a.address !== owner) throw new Error("refused: an account other than the owner must sign");
    if (!seen.includes(name)) seen.push(name);
  }
  return seen;
}

export interface PreparedSolanaTx {
  routeId: string;
  action: KaminoActionKind;
  owner: string;
  /** Raw mint units of the amount acted on; "all" for a full repayment. */
  amount: string;
  /** Unsigned v0 transaction, base64 wire format, fee payer = owner. */
  transaction: string;
  lastValidBlockHeight: string;
  programs: string[];
  steps: string[];
  simulation: { unitsConsumed: string | null; logs: string[] };
  summary: string;
}

export function createKaminoTxBuilder(options: { rpc: Rpc<SolanaRpcApi>; loadMarket: () => Promise<KaminoMarket> }) {
  const { rpc, loadMarket } = options;

  async function build(route: KaminoRoute, owner: string, action: KaminoActionKind, amount: bigint | "all"): Promise<PreparedSolanaTx> {
    if (action !== "repay" && amount === "all") throw new Error("only a repayment can be for the whole debt");
    if (amount !== "all" && amount <= 0n) throw new Error("amount must be positive");
    const market = await loadMarket();
    const instant = await getCurrentLedgerInstant(rpc as never);
    const signer = createNoopSigner(address(owner));
    const reserve = address(action === "deposit" || action === "withdraw" ? route.collateral.reserve : route.usdcReserve);
    const common = {
      kaminoMarket: market,
      reserveAddress: reserve,
      owner: signer,
      obligation: new VanillaObligation(PROGRAM_ID),
      useV2Ixs: true,
      scopeRefreshConfig: undefined,
      currentLedgerInstant: instant,
      includeAtaIxs: true,
      // Never create a user lookup table on the owner's behalf: that is extra rent they did not ask for.
      initUserMetadata: { skipInitialization: false, skipLutCreation: true },
    };
    // "all" repays the full accrued debt: the SDK takes u64::MAX for that.
    const sdkAmount = amount === "all" ? "18446744073709551615" : amount.toString();
    let built: KaminoAction;
    if (action === "deposit") built = await KaminoAction.buildDepositTxns({ ...common, amount: sdkAmount });
    else if (action === "borrow") built = await KaminoAction.buildBorrowTxns({ ...common, amount: sdkAmount });
    else if (action === "withdraw") built = await KaminoAction.buildWithdrawTxns({ ...common, amount: sdkAmount });
    else built = await KaminoAction.buildRepayTxns({ ...common, amount: sdkAmount, payer: signer });

    const ixs = KaminoAction.actionToIxs(built);
    const programs = checkInstructions(ixs, owner);
    const steps = [...built.setupIxsLabels, ...built.lendingIxsLabels, ...built.cleanupIxsLabels];

    const { value: latest } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
    const tables = await fetchAddressesForLookupTables([address(XSTOCKS_LOOKUP_TABLE)], rpc as never);
    const message = compressTransactionMessageUsingAddressLookupTables(
      pipe(
        createTransactionMessage({ version: 0 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
        (m) => appendTransactionMessageInstructions(ixs, m),
      ),
      tables,
    );
    const transaction = getBase64EncodedWireTransaction(compileTransaction(message));

    const sim = await rpc.simulateTransaction(transaction, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send();
    const logs = (sim.value.logs ?? []) as string[];
    if (sim.value.err) {
      const reason = logs.filter((l) => /Error|failed|insufficient/i.test(l)).slice(-3).join(" | ") || JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v));
      throw new Error(`simulation failed: ${reason}`);
    }
    const units = (n: bigint, d: number) => (Number(n) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: d });
    const what = amount === "all" ? "the whole USDC debt" : action === "deposit" || action === "withdraw"
      ? `${units(amount, route.collateral.decimals)} ${route.collateral.symbol}` : `${units(amount, 6)} USDC`;
    const summary = { deposit: `Supply ${what} to Kamino`, borrow: `Borrow ${what} from Kamino to your wallet`, repay: `Repay ${what} on Kamino`, withdraw: `Withdraw ${what} from Kamino to your wallet` }[action];
    return {
      routeId: route.routeId, action, owner, amount: amount === "all" ? "all" : amount.toString(),
      transaction, lastValidBlockHeight: latest.lastValidBlockHeight.toString(), programs, steps,
      simulation: { unitsConsumed: sim.value.unitsConsumed?.toString() ?? null, logs: logs.slice(-12) },
      summary,
    };
  }

  return { build };
}

/** Exposed for tests: the owner address as the SDK and this module see it. */
export const asAddress = (s: string): Address => address(s);

/**
 * Messages the server prepared and simulated, by SHA-256 of the message bytes, for `ttlMs`. A relay may
 * broadcast a wallet-signed transaction only if its message is byte-for-byte one of these, for the same
 * owner, and only once. A wallet that changed anything (fees, instructions) is refused.
 */
export function createPreparedStore(ttlMs = 120_000, now = () => Date.now()) {
  const entries = new Map<string, { owner: string; exp: number }>();
  const decode = (wireBase64: string) => {
    const tx = getTransactionDecoder().decode(Buffer.from(wireBase64, "base64"));
    return { tx, hash: createHash("sha256").update(Buffer.from(tx.messageBytes as unknown as Uint8Array)).digest("hex") };
  };
  return {
    remember(wireBase64: string, owner: string) {
      const t = now();
      for (const [k, v] of entries) if (v.exp < t) entries.delete(k);
      entries.set(decode(wireBase64).hash, { owner, exp: t + ttlMs });
    },
    /** The decoded transaction if it matches; the entry is used up. Throws on bytes that do not decode. */
    take(wireBase64: string, owner: string) {
      const { tx, hash } = decode(wireBase64);
      const e = entries.get(hash);
      if (!e || e.owner !== owner || e.exp < now()) return null;
      entries.delete(hash);
      return tx;
    },
  };
}
