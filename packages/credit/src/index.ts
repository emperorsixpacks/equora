/**
 * Equora credit accounts on Stellar: unsigned owner transactions, chain reads, and the constrained
 * delegate signer. The chain is the authority for balances and permissions; nothing here trusts the
 * database for either. Owner operations are only ever prepared for the owner's wallet to sign. The
 * signer signs exactly one kind of operation: `delegate_pay` on a known account, as built here.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  Account, Address, Asset, Contract, Keypair, Operation, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
  type Transaction,
} from "@stellar/stellar-sdk";

export const USDC_DECIMALS = 7;
const UNIT = 10n ** BigInt(USDC_DECIMALS);

export interface CreditNetwork {
  name: "testnet" | "mainnet";
  rpcUrl: string;
  passphrase: string;
  /** Native USDC's Stellar Asset Contract on this network. */
  usdc: string;
  usdcIssuer: string;
  /** sha256 of the audited credit-account Wasm, already uploaded to this network. */
  wasmHash: string;
}

/** Contract error codes, as the app names them. */
export const CONTRACT_ERRORS: Record<number, string> = {
  1: "INVALID_AMOUNT", 2: "INVALID_POLICY", 3: "ACCOUNT_PAUSED", 4: "GRANT_NOT_FOUND", 5: "GRANT_REVOKED",
  6: "GRANT_NOT_YET_VALID", 7: "GRANT_EXPIRED", 8: "STALE_POLICY", 9: "STALE_SEQUENCE", 10: "REQUEST_EXPIRED",
  11: "RECIPIENT_NOT_ALLOWED", 12: "PER_PAYMENT_LIMIT", 13: "PERIOD_LIMIT", 14: "LIFETIME_LIMIT",
  15: "ACCOUNT_PERIOD_LIMIT", 16: "PROTECTED_BALANCE", 17: "INSUFFICIENT_FUNDS", 18: "TOO_MANY_GRANTS",
  19: "OVERFLOW", 20: "ARCHIVED_STATE", 21: "INTENT_NOT_FOUND", 22: "DUPLICATE_INTENT", 23: "INTENT_CLOSED",
  24: "INTENT_EXPIRED", 25: "NOT_FULLY_FUNDED", 26: "OVER_RESERVE", 27: "INSUFFICIENT_FREE_CASH", 28: "TOO_MANY_INTENTS",
  29: "NOT_RELEASABLE", 30: "UNAUTHORIZED", 31: "EXPIRY_TOO_LATE", 32: "ACTION_NOT_ALLOWED",
};

export class CreditError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

// ----- Amounts -----

/** Strict decimal USDC to raw 7-decimal units. Rejects signs, exponents, extra digits and empty input. */
export function toRaw(amount: string): bigint {
  const m = /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(amount.trim());
  if (!m) throw new CreditError("INVALID_AMOUNT", "Enter an amount like 2 or 2.5, with at most 7 decimals.");
  return BigInt(m[1]!) * UNIT + BigInt((m[2] ?? "").padEnd(USDC_DECIMALS, "0"));
}
export function fromRaw(raw: bigint | string | number): string {
  const v = BigInt(raw);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const frac = (a % UNIT).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${a / UNIT}${frac ? `.${frac}` : ""}`;
}

// ----- Delegate key custody -----

/** AES-256-GCM with a server-only key. The plaintext secret exists only inside `sign`. */
export function sealSecret(secret: string, key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(secret, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
}
export function openSecret(sealed: string, key: Buffer): string {
  const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64"));
  const d = createDecipheriv("aes-256-gcm", key, iv!);
  d.setAuthTag(tag!);
  return Buffer.concat([d.update(body!), d.final()]).toString("utf8");
}
export function signerKey(env: Record<string, string | undefined>): Buffer {
  const raw = env.SIGNER_ENCRYPTION_KEY;
  const key = raw ? Buffer.from(raw, "base64") : null;
  if (!key || key.length !== 32) throw new CreditError("SIGNER_UNAVAILABLE", "The payment signer is not configured (SIGNER_ENCRYPTION_KEY).");
  return key;
}

// ----- ScVal helpers -----

const addr = (a: string) => new Address(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
const opt = (v: xdr.ScVal | null) => v ?? xdr.ScVal.scvVoid();
const bytes32 = (hex: string) => {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new CreditError("INVALID_REFERENCE", "reference must be 32 bytes of hex");
  return xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
};
/** A request id or reference as the 32-byte digest the contract records. Never the text itself. */
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export interface GrantTerms {
  maxPerPayment: bigint;
  periodCap: bigint;
  lifetimeCap: bigint | null;
  validUntil: bigint;
  recipients: string[];
  /**
   * `ACT_*` bits the delegate may use. `null` only for grants on accounts deployed before action
   * flags, which allowed every delegate action implicitly.
   */
  actions: number | null;
}
/** Grant action bits, as the contract defines them. Each is granted explicitly by the owner. */
export const ACT = { pay: 1, open: 2, reserve: 4, settle: 8 } as const;
export type GrantAction = keyof typeof ACT;
export const ACT_ALL = ACT.pay | ACT.open | ACT.reserve | ACT.settle;
export const actionBits = (list: readonly GrantAction[]) => list.reduce((b, a) => b | ACT[a], 0);
export const actionList = (bits: number | null): GrantAction[] =>
  (Object.keys(ACT) as GrantAction[]).filter((a) => bits === null || (bits & ACT[a]) !== 0);
/** True if the grant lets its delegate do `a`. Legacy grants (no flags) allowed everything. */
export const allows = (t: GrantTerms, a: GrantAction) => t.actions === null || (t.actions & ACT[a]) !== 0;
function termsVal(t: GrantTerms) {
  // Struct fields in the contract's (alphabetical) order. Legacy accounts have no `actions` field.
  return xdr.ScVal.scvMap([
    ...(t.actions === null ? [] : [new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("actions"), val: u32(t.actions) })]),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("lifetime_cap"), val: opt(t.lifetimeCap === null ? null : i128(t.lifetimeCap)) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("max_per_payment"), val: i128(t.maxPerPayment) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("period_cap"), val: i128(t.periodCap) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("recipients"), val: xdr.ScVal.scvVec(t.recipients.map(addr)) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("valid_until"), val: u64(t.validUntil) }),
  ]);
}

export function validAccount(a: unknown): a is string {
  return typeof a === "string" && StrKey.isValidEd25519PublicKey(a);
}
export function validContract(a: unknown): a is string {
  return typeof a === "string" && StrKey.isValidContract(a);
}

// ----- Views -----

export interface AccountView {
  owner: string; token: string; balance: bigint; spendable: bigint;
  policy: { revision: number; paused: boolean; floor: bigint; windowCap: bigint | null; periodSecs: bigint; anchor: bigint };
  windowSpent: bigint; windowEndsAt: bigint; nextGrantId: number; activeGrants: number; ledgerTime: bigint;
  /** False for accounts deployed before liquidity intents: they still pay, but hold no intents. */
  intents: boolean;
  /** Cash held for open intents; nothing else may spend it. */
  reserved: bigint; windowCommitted: bigint; nextIntentId: bigint; activeIntents: number;
}
export interface GrantView {
  delegate: string; status: "Active" | "Revoked"; revision: number; validFrom: bigint; periodSecs: bigint;
  terms: GrantTerms; windowSpent: bigint; windowEndsAt: bigint; lifetimeSpent: bigint; nextSequence: bigint; ledgerTime: bigint;
  windowCommitted: bigint; lifetimeCommitted: bigint;
}
export type IntentState = "Open" | "Settled" | "Canceled" | "Released";
export interface IntentView {
  id: bigint; digest: string; recipient: string; target: bigint; reserved: bigint; expiresAt: bigint;
  grantId: number | null; grantRevision: number; accountRevision: number; state: IntentState;
  createdAt: bigint; closedAt: bigint;
  /** "OK" when the intent's own settler could settle it now, else the contract's reason. */
  blocker: string; ledgerTime: bigint;
}
/** The calls a grant's delegate key may ever sign. Nothing else: no grants, withdrawals or transfers. */
export const DELEGATE_CALLS = ["delegate_pay", "open_intent", "reserve_cash", "settle_intent", "release_intent"] as const;
export type DelegateCall = (typeof DELEGATE_CALLS)[number];

export function createCredit(net: CreditNetwork) {
  const server = new rpc.Server(net.rpcUrl, { allowHttp: net.rpcUrl.startsWith("http://") });
  const FEE = "1000000"; // a ceiling in stroops; simulation sets the real resource fee

  async function prepare(source: string, op: xdr.Operation, timeout = 300): Promise<Transaction> {
    const tx = new TransactionBuilder(await server.getAccount(source), { fee: FEE, networkPassphrase: net.passphrase })
      .addOperation(op).setTimeout(timeout).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw simulationError(sim.error);
    return rpc.assembleTransaction(tx, sim).build();
  }

  async function simulateRead(contract: string, method: string, ...args: xdr.ScVal[]) {
    // Simulation needs no real source account, so reads never touch a user's sequence number.
    const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), { fee: FEE, networkPassphrase: net.passphrase })
      .addOperation(new Contract(contract).call(method, ...args)).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw simulationError(sim.error);
    return scValToNative(sim.result!.retval);
  }

  function simulationError(message: string) {
    const code = /Error\(Contract, #(\d+)\)/.exec(message)?.[1];
    if (code) return new CreditError(CONTRACT_ERRORS[Number(code)] ?? `CONTRACT_${code}`, `The account refused: ${CONTRACT_ERRORS[Number(code)] ?? code}`);
    if (/trustline|TrustLine/.test(message)) return new CreditError("RECIPIENT_TRUSTLINE_MISSING", "The recipient has no USDC trustline.");
    return new CreditError("SIMULATION_FAILED", message.split("\n")[0]!.slice(0, 300));
  }

  const toAccount = (v: any): AccountView => ({
    owner: v.owner, token: v.token, balance: BigInt(v.balance), spendable: BigInt(v.spendable),
    policy: {
      revision: Number(v.policy.revision), paused: v.policy.paused, floor: BigInt(v.policy.floor),
      windowCap: v.policy.window_cap === undefined || v.policy.window_cap === null ? null : BigInt(v.policy.window_cap),
      periodSecs: BigInt(v.policy.period_secs), anchor: BigInt(v.policy.anchor),
    },
    windowSpent: BigInt(v.window_spent), windowEndsAt: BigInt(v.window_ends_at), nextGrantId: Number(v.next_grant_id),
    activeGrants: Number(v.active_grants), ledgerTime: BigInt(v.ledger_time),
    intents: v.reserved !== undefined, reserved: BigInt(v.reserved ?? 0), windowCommitted: BigInt(v.window_committed ?? 0),
    nextIntentId: BigInt(v.next_intent_id ?? 0), activeIntents: Number(v.active_intents ?? 0),
  });
  const toGrant = (v: any): GrantView => ({
    delegate: v.grant.delegate, status: Array.isArray(v.grant.status) ? v.grant.status[0] : v.grant.status, revision: Number(v.grant.revision),
    validFrom: BigInt(v.grant.valid_from), periodSecs: BigInt(v.grant.period_secs),
    terms: {
      maxPerPayment: BigInt(v.grant.terms.max_per_payment), periodCap: BigInt(v.grant.terms.period_cap),
      lifetimeCap: v.grant.terms.lifetime_cap === undefined || v.grant.terms.lifetime_cap === null ? null : BigInt(v.grant.terms.lifetime_cap),
      validUntil: BigInt(v.grant.terms.valid_until), recipients: v.grant.terms.recipients,
      actions: v.grant.terms.actions === undefined || v.grant.terms.actions === null ? null : Number(v.grant.terms.actions),
    },
    windowSpent: BigInt(v.window_spent), windowEndsAt: BigInt(v.window_ends_at), lifetimeSpent: BigInt(v.lifetime_spent),
    nextSequence: BigInt(v.next_sequence), ledgerTime: BigInt(v.ledger_time),
    windowCommitted: BigInt(v.window_committed ?? 0), lifetimeCommitted: BigInt(v.lifetime_committed ?? 0),
  });
  /** Builds, checks, signs and sends one allowlisted delegate call; the hash is recorded before broadcast. */
  async function signDelegate(delegate: Keypair, contract: string, call: DelegateCall, args: xdr.ScVal[], onSubmitted: (hash: string) => Promise<void>) {
    const tx = await prepare(delegate.publicKey(), new Contract(contract).call(call, ...args), 120);
    assertOnlyDelegateCall(tx, contract, call, args, delegate.publicKey());
    tx.sign(delegate);
    const hash = Buffer.from(tx.hash()).toString("hex");
    await onSubmitted(hash);
    const sent = await server.sendTransaction(tx);
    if (sent.status === "ERROR") throw new CreditError("TX_REJECTED", "Stellar rejected the transaction. Nothing moved.");
    const result = await confirmed(hash);
    return { hash, ledger: result?.ledger ?? null, status: result ? "CONFIRMED" as const : "UNKNOWN" as const };
  }
  const variant = (x: unknown) => String(Array.isArray(x) ? x[0] : x);
  const toIntent = (v: any): IntentView => ({
    id: BigInt(v.id), digest: Buffer.from(v.intent.digest).toString("hex"), recipient: v.intent.recipient,
    target: BigInt(v.intent.target), reserved: BigInt(v.intent.reserved), expiresAt: BigInt(v.intent.expires_at),
    grantId: v.intent.grant_id === undefined || v.intent.grant_id === null ? null : Number(v.intent.grant_id),
    grantRevision: Number(v.intent.grant_revision), accountRevision: Number(v.intent.account_revision),
    state: variant(v.intent.state) as IntentState, createdAt: BigInt(v.intent.created_at), closedAt: BigInt(v.intent.closed_at),
    blocker: Number(v.blocker) === 0 ? "OK" : CONTRACT_ERRORS[Number(v.blocker)] ?? `CONTRACT_${v.blocker}`, ledgerTime: BigInt(v.ledger_time),
  });

  async function confirmed(hash: string, attempts = 40) {
    const r = await server.pollTransaction(hash, { attempts });
    if (r.status === "SUCCESS") return r;
    if (r.status === "NOT_FOUND") return null;
    throw new CreditError("TX_FAILED", `Transaction ${hash} ${r.status.toLowerCase()}.`);
  }

  return {
    net,
    server,

    // ----- Reads -----
    account: async (contract: string) => toAccount(await simulateRead(contract, "get_account")),
    grant: async (contract: string, id: number) => {
      const v = await simulateRead(contract, "get_grant", u32(id));
      return v === null || v === undefined ? null : toGrant(v);
    },
    intent: async (contract: string, id: bigint) => {
      const v = await simulateRead(contract, "get_intent", u64(id));
      return v === null || v === undefined ? null : toIntent(v);
    },
    intentByDigest: async (contract: string, digestHex: string) => {
      const v = await simulateRead(contract, "intent_by_digest", bytes32(digestHex));
      return v === null || v === undefined ? null : BigInt(v);
    },
    /** 0 when the contract would accept the payment now, else the contract's reason. */
    async preview(contract: string, grantId: number, recipient: string, amount: bigint) {
      const [acct, g] = await Promise.all([this.account(contract), this.grant(contract, grantId)]);
      if (!g) return { code: "GRANT_NOT_FOUND", account: acct, grant: null };
      const expires = acct.ledgerTime + 600n;
      const code = Number(await simulateRead(contract, "preview_payment", u32(grantId), u32(g.revision), u32(acct.policy.revision), u64(g.nextSequence), addr(recipient), i128(amount), u64(expires)));
      return { code: code === 0 ? "OK" : CONTRACT_ERRORS[code] ?? `CONTRACT_${code}`, account: acct, grant: g };
    },
    async wasmMatches(contract: string) {
      const code = await server.getContractWasmByContractId(contract);
      return createHash("sha256").update(code).digest("hex") === net.wasmHash;
    },
    usdcBalance: async (account: string) => {
      try { return BigInt(await simulateRead(net.usdc, "balance", addr(account))); } catch { return 0n; }
    },
    confirmed,

    // ----- Unsigned owner transactions -----
    deployTx: (owner: string, o: { periodSecs: bigint; windowCap: bigint | null; floor: bigint }) => prepare(owner, Operation.createCustomContract({
      address: new Address(owner), wasmHash: Buffer.from(net.wasmHash, "hex"), salt: randomBytes(32),
      constructorArgs: [addr(owner), addr(net.usdc), u64(o.periodSecs), opt(o.windowCap === null ? null : i128(o.windowCap)), i128(o.floor)],
    })),
    depositTx: (owner: string, contract: string, amount: bigint, ref: string) =>
      prepare(owner, new Contract(contract).call("deposit", addr(owner), i128(amount), bytes32(ref))),
    withdrawTx: (owner: string, contract: string, amount: bigint) => prepare(owner, new Contract(contract).call("owner_withdraw", i128(amount))),
    ownerPayTx: (owner: string, contract: string, recipient: string, amount: bigint, ref: string) =>
      prepare(owner, new Contract(contract).call("owner_pay", addr(recipient), i128(amount), bytes32(ref))),
    policyTx: (owner: string, contract: string, revision: number, p: { paused: boolean; floor: bigint; windowCap: bigint | null }) =>
      prepare(owner, new Contract(contract).call("set_account_policy", u32(revision), xdr.ScVal.scvBool(p.paused), i128(p.floor), opt(p.windowCap === null ? null : i128(p.windowCap)))),
    createGrantTx: (owner: string, contract: string, delegate: string, periodSecs: bigint, validFrom: bigint, terms: GrantTerms) =>
      prepare(owner, new Contract(contract).call("create_grant", addr(delegate), u64(periodSecs), u64(validFrom), termsVal(terms))),
    revokeGrantTx: (owner: string, contract: string, grantId: number, revision: number) =>
      prepare(owner, new Contract(contract).call("revoke_grant", u32(grantId), u32(revision))),

    // ----- Liquidity intents: owner transactions, unsigned -----
    openIntentTx: (owner: string, contract: string, i: { digest: string; recipient: string; target: bigint; expiresAt: bigint; grantId: number | null; grantRevision: number; accountRevision: number }) =>
      prepare(owner, new Contract(contract).call("open_intent", addr(owner), bytes32(i.digest), addr(i.recipient), i128(i.target), u64(i.expiresAt),
        opt(i.grantId === null ? null : u32(i.grantId)), u32(i.grantRevision), u32(i.accountRevision))),
    reserveCashTx: (owner: string, contract: string, id: bigint, amount: bigint, ref: string) =>
      prepare(owner, new Contract(contract).call("reserve_cash", addr(owner), u64(id), i128(amount), bytes32(ref))),
    depositForIntentTx: (owner: string, contract: string, id: bigint, amount: bigint, ref: string) =>
      prepare(owner, new Contract(contract).call("deposit_for_intent", u64(id), i128(amount), bytes32(ref))),
    ownerSettleTx: (owner: string, contract: string, id: bigint) => prepare(owner, new Contract(contract).call("settle_intent", addr(owner), u64(id))),
    cancelIntentTx: (owner: string, contract: string, id: bigint) => prepare(owner, new Contract(contract).call("cancel_intent", u64(id))),
    releaseIntentTx: (source: string, contract: string, id: bigint) => prepare(source, new Contract(contract).call("release_intent", u64(id))),
    /** Testnet only: a USDC trustline plus a small XLM→USDC swap on the testnet DEX, for demo funds. */
    async testnetUsdcTx(owner: string, usdc: string) {
      if (net.name !== "testnet") throw new CreditError("TESTNET_ONLY", "Only on testnet.");
      const asset = new Asset("USDC", net.usdcIssuer);
      const trusted = await server.getTrustline(owner, asset).then(() => true, () => false);
      const b = new TransactionBuilder(await server.getAccount(owner), { fee: FEE, networkPassphrase: net.passphrase });
      if (!trusted) b.addOperation(Operation.changeTrust({ asset }));
      return b.addOperation(Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: "200", destination: owner, destAsset: asset, destAmount: usdc }))
        .setTimeout(300).build();
    },

    // ----- The constrained delegate signer -----

    /**
     * Pays from a grant with the grant's own delegate key. Rebuilds the call from typed inputs, reads
     * the current revisions and sequence from chain, simulates, and refuses to sign unless the
     * transaction is exactly one `delegate_pay` on `contract` with these arguments, from the delegate.
     * `onSubmitted` runs with the hash before broadcast so an uncertain result can be reconciled.
     */
    async delegatePay(p: {
      contract: string; grantId: number; sealedSecret: string; key: Buffer; recipient: string; amount: bigint;
      requestId: string; ttlSecs?: number; onSubmitted: (hash: string, sequence: bigint) => Promise<void>;
    }) {
      const delegate = Keypair.fromSecret(openSecret(p.sealedSecret, p.key));
      const [acct, g] = await Promise.all([this.account(p.contract), this.grant(p.contract, p.grantId)]);
      if (!g) throw new CreditError("GRANT_NOT_FOUND", "No such grant.");
      if (g.delegate !== delegate.publicKey()) throw new CreditError("UNAUTHORIZED", "This signer is not the grant's delegate.");
      const expires = acct.ledgerTime + BigInt(p.ttlSecs ?? 300);
      const args = [u32(p.grantId), u32(g.revision), u32(acct.policy.revision), u64(g.nextSequence), bytes32(p.requestId), addr(p.recipient), i128(p.amount), u64(expires)];
      const tx = await prepare(delegate.publicKey(), new Contract(p.contract).call("delegate_pay", ...args), 120);
      assertOnlyDelegateCall(tx, p.contract, "delegate_pay", args, delegate.publicKey());
      tx.sign(delegate);
      const hash = Buffer.from(tx.hash()).toString("hex");
      await p.onSubmitted(hash, g.nextSequence);
      const sent = await server.sendTransaction(tx);
      if (sent.status === "ERROR") throw new CreditError("TX_REJECTED", "Stellar rejected the payment. Nothing moved.");
      const result = await confirmed(hash);
      return { hash, sequence: g.nextSequence, ledger: result?.ledger ?? null, status: result ? "CONFIRMED" as const : "UNKNOWN" as const };
    },

    /**
     * Settles one funded intent, or releases one that can no longer settle, with its grant's own key.
     * Checks the live intent first: it must belong to this grant, and settling needs no blocker. Signs
     * only that one call on `contract`; the delegate pays the fee and nothing else.
     */
    async delegateIntent(p: {
      call: "settle_intent" | "release_intent"; contract: string; grantId: number; intentId: bigint; sealedSecret: string; key: Buffer;
      onSubmitted: (hash: string) => Promise<void>;
    }) {
      const delegate = Keypair.fromSecret(openSecret(p.sealedSecret, p.key));
      const [i, g] = await Promise.all([this.intent(p.contract, p.intentId), this.grant(p.contract, p.grantId)]);
      if (!i) throw new CreditError("INTENT_NOT_FOUND", "No such intent on chain.");
      if (!g || g.delegate !== delegate.publicKey() || i.grantId !== p.grantId) throw new CreditError("UNAUTHORIZED", "This signer is not the intent's delegate.");
      if (p.call === "settle_intent" && i.blocker !== "OK") throw new CreditError(i.blocker, `The account would refuse: ${i.blocker}`);
      const args = p.call === "settle_intent" ? [addr(delegate.publicKey()), u64(p.intentId)] : [u64(p.intentId)];
      return signDelegate(delegate, p.contract, p.call, args, p.onSubmitted);
    },

    /**
     * Opens an exact intent under a grant with the grant's own key (needs the grant's OPEN flag). The
     * revisions are read from chain now, so the intent binds the grant and policy as they stand.
     */
    async delegateOpen(p: {
      contract: string; grantId: number; sealedSecret: string; key: Buffer;
      digest: string; recipient: string; target: bigint; expiresAt: bigint; onSubmitted: (hash: string) => Promise<void>;
    }) {
      const delegate = Keypair.fromSecret(openSecret(p.sealedSecret, p.key));
      const [acct, g] = await Promise.all([this.account(p.contract), this.grant(p.contract, p.grantId)]);
      if (!g || g.delegate !== delegate.publicKey()) throw new CreditError("UNAUTHORIZED", "This signer is not the grant's delegate.");
      if (!allows(g.terms, "open")) throw new CreditError("ACTION_NOT_ALLOWED", "This grant does not let its delegate open intents.");
      const args = [addr(delegate.publicKey()), bytes32(p.digest), addr(p.recipient), i128(p.target), u64(p.expiresAt), opt(u32(p.grantId)), u32(g.revision), u32(acct.policy.revision)];
      return signDelegate(delegate, p.contract, "open_intent", args, p.onSubmitted);
    },

    /** Reserves free cash above the floor for an intent under this grant (needs the RESERVE flag). */
    async delegateReserve(p: {
      contract: string; grantId: number; intentId: bigint; amount: bigint; ref: string; sealedSecret: string; key: Buffer;
      onSubmitted: (hash: string) => Promise<void>;
    }) {
      const delegate = Keypair.fromSecret(openSecret(p.sealedSecret, p.key));
      const [i, g] = await Promise.all([this.intent(p.contract, p.intentId), this.grant(p.contract, p.grantId)]);
      if (!i || i.grantId !== p.grantId || !g || g.delegate !== delegate.publicKey()) throw new CreditError("UNAUTHORIZED", "This signer is not the intent's delegate.");
      if (!allows(g.terms, "reserve")) throw new CreditError("ACTION_NOT_ALLOWED", "This grant does not let its delegate reserve cash.");
      const args = [addr(delegate.publicKey()), u64(p.intentId), i128(p.amount), bytes32(p.ref)];
      return signDelegate(delegate, p.contract, "reserve_cash", args, p.onSubmitted);
    },
  };

}

/** The one invocation the signer will sign. Anything else (other functions, contracts, ops) is refused. */
export function assertOnlyDelegatePay(tx: Transaction, contract: string, args: xdr.ScVal[], delegate: string) {
  assertOnlyDelegateCall(tx, contract, "delegate_pay", args, delegate);
}
export function assertOnlyDelegateCall(tx: Transaction, contract: string, fnName: DelegateCall, args: xdr.ScVal[], delegate: string) {
  if (!DELEGATE_CALLS.includes(fnName)) throw new CreditError("SIGNER_REFUSED", "not a delegate call");
  if (tx.source !== delegate || tx.operations.length !== 1) throw new CreditError("SIGNER_REFUSED", "unexpected transaction shape");
  const op = tx.operations[0]!;
  if (op.type !== "invokeHostFunction") throw new CreditError("SIGNER_REFUSED", "not a contract call");
  const fn = op.func as unknown as xdr.HostFunction;
  if (fn.type !== "hostFunctionTypeInvokeContract") throw new CreditError("SIGNER_REFUSED", "not a contract call");
  const call = fn.invokeContract;
  const target = Address.fromScAddress(call.contractAddress).toString();
  const same = call.args.length === args.length && call.args.every((a, i) => a.equals(args[i]!));
  if (target !== contract || String(call.functionName) !== fnName || !same) throw new CreditError("SIGNER_REFUSED", "call does not match the approved call");
  // Auth must be the delegate's own source-account auth for this one call, with no sub-invocations.
  for (const entry of (op.auth ?? []) as unknown as xdr.SorobanAuthorizationEntry[]) {
    if (entry.credentials.type !== "sorobanCredentialsSourceAccount") throw new CreditError("SIGNER_REFUSED", "unexpected authorization");
    if (entry.rootInvocation.subInvocations.length) throw new CreditError("SIGNER_REFUSED", "unexpected sub-invocation");
  }
}

export const testnetFriendbot = async (account: string) => {
  const res = await fetch(`https://friendbot.stellar.org?addr=${account}`, { signal: AbortSignal.timeout(30_000) });
  // 400 means already funded, which is fine.
  if (!res.ok && res.status !== 400) throw new CreditError("FRIENDBOT", `friendbot HTTP ${res.status}`);
};

export type Credit = ReturnType<typeof createCredit>;
