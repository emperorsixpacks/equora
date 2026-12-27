/**
 * Liquidity intents: exact on-chain obligations an account reserves cash for and settles once.
 *
 * Owner steps (open, reserve, deposit, owner-only settle, cancel, release) return unsigned transactions
 * for the owner's own wallet. Every confirmation reads the transaction back from chain, checks it was
 * exactly the expected call on this account for this intent, and then re-reads the intent: the
 * contract is the authority and these rows only mirror it. Delegated settlement is signed by the
 * grant's own sealed key, allowlisted to `settle_intent` for this one intent, claimed once here and
 * one-shot on chain.
 */
import { Address, TransactionBuilder, scValToNative, type Transaction, xdr as X } from "@stellar/stellar-sdk";
import { CreditError, digest, fromRaw, toRaw, validAccount, type Credit, type IntentView } from "./index";
import { borrowNeed, canonical, plan, planHash, planJson, treasuryUsable, type Plan } from "./planner";
import type { Router } from "./service";
import type { CreditEnv, CreditStore, IntentRow } from "./store";

const PLAN_TTL_MS = 10 * 60_000;
const MAX_LABEL = 40;
/** Contract calls a confirmation may name, mapped to the receipt kind they produce. */
const CALLS: Record<string, "open" | "reserve" | "deposit" | "settle" | "cancel" | "release"> = {
  open_intent: "open", reserve_cash: "reserve", deposit_for_intent: "deposit", settle_intent: "settle", cancel_intent: "cancel", release_intent: "release",
};
/** A bridge leg's route and the CCTP direction that carries it. */
const BRIDGE_DIRECTION: Record<string, "to_stellar" | "sol_to_stellar"> = { "base-wallet": "to_stellar", "solana-wallet": "sol_to_stellar" };
const bridgeLeg = (p: { quote: any; chosen: string | null }) =>
  ((p.quote.options ?? []) as { id: string; legs: { kind: string; routeId?: string; amount: string }[] }[]).find((o) => o.id === p.chosen)?.legs.find((l) => l.kind === "bridge") as { routeId: string; amount: string } | undefined;

/** The parts of a tracked CCTP transfer the intent needs. Amounts are CCTP's 6 decimals. */
export interface BridgeTransfer {
  id: string; direction: "to_stellar" | "sol_to_stellar" | "to_base" | "stellar_to_sol"; stellarAddress: string; state: string;
  burnTx: string; mintTx: string | null; amount: string | null; fee: string | null; error: string | null;
}

const TERMINAL: Record<string, IntentRow["status"]> = { Settled: "settled", Canceled: "canceled", Released: "released" };

function label(v: unknown, what: string) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > MAX_LABEL || /[\u0000-\u001f<>]/.test(s)) throw new CreditError("INVALID_INPUT", `${what} must be 1-${MAX_LABEL} plain characters.`);
  return s;
}
const amount = (v: unknown) => toRaw(typeof v === "string" ? v : String(v ?? ""));

/**
 * The phase people see. OPEN/PARTIALLY_FUNDED/FUNDED/EXPIRED are derived from the open intent's
 * reservation and deadline; the rest are terminal states the contract recorded.
 */
export function phase(i: IntentView) {
  if (i.state !== "Open") return i.state.toUpperCase();
  if (i.ledgerTime >= i.expiresAt) return "EXPIRED";
  if (i.reserved === 0n) return "OPEN";
  return i.reserved < i.target ? "PARTIALLY_FUNDED" : "FUNDED";
}

/** The digest the contract stores: binds account, network, payee, amount, deadline, grant and request. */
export function intentDigest(t: { passphrase: string; contract: string; recipient: string; amount: bigint; expiresAt: bigint; grantId: number | null; key: string; purpose: string | null }) {
  return digest(canonical({
    v: 1, network: digest(t.passphrase), treasury: t.contract, recipient: t.recipient, amount: t.amount, expiresAt: t.expiresAt,
    grantId: t.grantId, request: digest(t.key), purpose: t.purpose === null ? null : digest(t.purpose),
  }));
}

export function createIntentService(o: {
  credit: Credit; store: CreditStore; env: CreditEnv; key: () => Buffer;
  flags: { mainnetWrites: boolean; delegatePayments: boolean };
}) {
  const { credit, store, env } = o;
  const writable = () => {
    if (env === "mainnet" && !o.flags.mainnetWrites) throw new CreditError("MAINNET_WRITES_DISABLED", "Mainnet account changes are switched off for this pilot.");
  };
  const xdr = (tx: { toXDR(): string }) => tx.toXDR();

  async function ownAccount(owner: string, id: string) {
    const a = await store.account(env, owner, id);
    if (!a) throw new CreditError("NOT_FOUND", "No such account for this wallet.");
    return a;
  }
  async function ownIntent(owner: string, id: string, row: string) {
    const a = await ownAccount(owner, id);
    const i = await store.intent(a.id, row);
    if (!i) throw new CreditError("NOT_FOUND", "No such intent.");
    return { a, i };
  }
  /** The live intent for an opened row; refuses drafts and intents the chain never opened. */
  async function live(contract: string, i: IntentRow) {
    if (!i.intentId) throw new CreditError("NOT_OPEN", "Open this intent on chain first.");
    const c = await credit.intent(contract, BigInt(i.intentId));
    if (!c) throw new CreditError("INTENT_NOT_FOUND", "The chain has no such intent.");
    return c;
  }
  async function grantFor(accountId: string, row: string | null) {
    if (!row) return null;
    const g = await store.grant(accountId, row);
    if (!g?.grantId) throw new CreditError("NOT_FOUND", "No such grant.");
    return g;
  }

  /** The chain's word on an intent row: terminal states are copied over; a stuck settlement is reconciled. */
  async function sync(contract: string, i: IntentRow): Promise<{ row: IntentRow; chain: IntentView | null }> {
    if (!i.intentId) return { row: i, chain: null };
    const c = await credit.intent(contract, BigInt(i.intentId));
    if (!c) return { row: i, chain: null };
    const terminal = TERMINAL[c.state];
    if (terminal && i.status !== terminal) return { row: (await store.setIntent(i.id, { status: terminal }))!, chain: c };
    if (c.state === "Open" && ["settling", "unknown"].includes(i.status)) {
      if (i.settleTx) {
        const r = await credit.confirmed(i.settleTx, 3).catch(() => null);
        if (r) return { row: (await store.setIntent(i.id, { status: "settled" }))!, chain: await credit.intent(contract, BigInt(i.intentId)) };
      }
      // Still open on chain: a settlement that never landed. A claim with no hash gets two minutes to
      // sign (another request may be mid-signing); a signed one, ten (its transaction lives 120 s).
      const age = Date.now() - new Date(i.updatedAt).getTime();
      if (age > (i.settleTx ? 10 * 60_000 : 120_000)) return { row: (await store.setIntent(i.id, { status: "open", reason: i.settleTx ? "SETTLEMENT_NOT_ON_CHAIN" : "SIGNER_INTERRUPTED" }))!, chain: c };
    }
    return { row: i, chain: c };
  }

  async function view(contract: string, row: IntentRow) {
    const { row: i, chain } = await sync(contract, row);
    const [receipts, p] = await Promise.all([store.receipts(i.id), store.latestPlan(i.id)]);
    return {
      id: i.id, status: i.status, reason: i.reason, by: i.requestedBy, recipient: i.recipient, amount: fromRaw(BigInt(i.amount)), raw: i.amount, decimals: 7,
      purpose: i.purpose, digest: i.digest, grant: i.grantRow, expiresAt: Number(i.expiresAt), intentId: i.intentId, openTx: i.openTx, settleTx: i.settleTx, closeTx: i.closeTx,
      chain: chain && {
        state: chain.state, phase: phase(chain), reserved: fromRaw(chain.reserved), remaining: fromRaw(chain.target - chain.reserved),
        blocker: chain.blocker, grantId: chain.grantId, ledgerTime: Number(chain.ledgerTime),
      },
      receipts: receipts.map((r) => ({ ...r, amount: r.amount === null ? null : fromRaw(BigInt(r.amount)) })),
      plan: p && planView(p),
      createdAt: i.createdAt,
    };
  }
  const planView = (p: NonNullable<Awaited<ReturnType<CreditStore["latestPlan"]>>>) => ({
    id: p.id, revision: p.revision, hash: p.hash, status: p.status, chosen: p.chosen, expiresAt: p.expiresAt, approvedAt: p.approvedAt, ...p.quote,
  });

  /** Reads a confirmed transaction and checks it is exactly one call to this account. */
  async function confirmedCall(contract: string, hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new CreditError("INVALID_INPUT", "That is not a Stellar transaction hash.");
    const r = await credit.confirmed(hash);
    if (!r) throw new CreditError("NOT_CONFIRMED", "The transaction is not on chain yet. Try again in a few seconds.");
    const tx = TransactionBuilder.fromXDR(r.envelopeXdr, credit.net.passphrase) as Transaction;
    const op = tx.operations.length === 1 ? tx.operations[0]! : null;
    const fn = op?.type === "invokeHostFunction" ? (op.func as unknown as X.HostFunction) : null;
    if (!fn || fn.type !== "hostFunctionTypeInvokeContract") throw new CreditError("WRONG_TRANSACTION", "That transaction is not a call to this account.");
    const call = fn.invokeContract;
    if (Address.fromScAddress(call.contractAddress).toString() !== contract) throw new CreditError("WRONG_TRANSACTION", "That transaction called another contract.");
    const name = String(call.functionName);
    if (!CALLS[name]) throw new CreditError("WRONG_TRANSACTION", "That transaction is not an intent step.");
    return { kind: CALLS[name]!, args: call.args.map((a) => scValToNative(a)), ledger: r.ledger, source: tx.source };
  }

  const svc = {
    /** Every intent of one account, newest first, each read back from chain. */
    async list(owner: string, id: string, limit = 50) {
      const a = await ownAccount(owner, id);
      return Promise.all((await store.intents(a.id, limit)).map((i) => view(a.contract, i)));
    },
    async get(owner: string, id: string, row: string) {
      const { a, i } = await ownIntent(owner, id, row);
      return view(a.contract, i);
    },

    /**
     * Records an intent draft (idempotent by key: the same key with other terms is refused) and, for the
     * owner, returns the unsigned `open_intent`. Its simulation runs every contract rule now, so caps,
     * recipients and deadlines are checked before the owner signs.
     */
    async draft(owner: string, id: string, input: { grant?: unknown; recipient: unknown; amount: unknown; purpose?: unknown; ttlMinutes?: unknown; idempotencyKey: unknown; by: "owner" | "agent" }) {
      writable();
      const a = await ownAccount(owner, id);
      const v = await credit.account(a.contract);
      if (!v.intents) throw new CreditError("INTENTS_UNSUPPORTED", "This account was deployed before liquidity intents. Create a new account to use them.");
      const key = typeof input.idempotencyKey === "string" && /^[\w-]{8,80}$/.test(input.idempotencyKey) ? input.idempotencyKey : null;
      if (!key) throw new CreditError("INVALID_INPUT", "An intent needs an idempotency key of 8-80 letters, digits, - or _.");
      if (!validAccount(input.recipient)) throw new CreditError("INVALID_RECIPIENT", "The payee must be a Stellar G… address.");
      if (input.recipient === owner) throw new CreditError("INVALID_RECIPIENT", "An intent pays someone else; withdraw to pay yourself.");
      const raw = amount(input.amount);
      const purpose = input.purpose ? label(input.purpose, "The purpose") : null;
      const g = input.grant ? await grantFor(a.id, String(input.grant)) : null;
      const chainGrant = g ? await credit.grant(a.contract, g.grantId!) : null;
      if (g && (!chainGrant || chainGrant.status === "Revoked")) throw new CreditError("GRANT_REVOKED", "That grant is revoked.");
      if (chainGrant && !chainGrant.terms.recipients.includes(input.recipient)) throw new CreditError("RECIPIENT_NOT_ALLOWED", "That grant may not pay this payee.");

      const ttl = Number(input.ttlMinutes ?? 60);
      if (!Number.isInteger(ttl) || ttl < 5 || ttl > 30 * 24 * 60) throw new CreditError("INVALID_INPUT", "The deadline must be 5 minutes to 30 days away.");
      let expiresAt = v.ledgerTime + BigInt(ttl * 60);
      if (chainGrant) {
        // A delegated intent must settle within the grant's life and the current grant and account windows.
        const latest = [chainGrant.terms.validUntil, chainGrant.windowEndsAt, v.windowEndsAt].reduce((x, y) => (x < y ? x : y));
        if (expiresAt > latest) {
          if (latest - v.ledgerTime < 300n) throw new CreditError("EXPIRY_TOO_LATE", "The grant's budget window ends in under 5 minutes. Try again after it resets.");
          expiresAt = latest;
        }
      }
      const d = intentDigest({ passphrase: credit.net.passphrase, contract: a.contract, recipient: input.recipient, amount: raw, expiresAt, grantId: g?.grantId ?? null, key, purpose });
      const { row, created } = await store.addIntent({ accountId: a.id, grantRow: g?.id ?? null, key, by: input.by, recipient: input.recipient, amount: raw, purpose, digest: d, expiresAt });
      if (!created && (row.recipient !== input.recipient || row.amount !== raw.toString() || row.grantRow !== (g?.id ?? null) || row.purpose !== purpose))
        throw new CreditError("IDEMPOTENCY_CONFLICT", "That idempotency key was used for a different intent.");
      return { intent: await view(a.contract, row), xdr: input.by === "owner" && row.status === "draft" ? await svc.openTx(owner, id, row.id) : null };
    },

    /** The unsigned `open_intent` for a draft, with today's grant and account revisions. */
    async openTx(owner: string, id: string, row: string) {
      writable();
      const { a, i } = await ownIntent(owner, id, row);
      if (i.status !== "draft") throw new CreditError("NOT_DRAFT", "This intent is already open.");
      const v = await credit.account(a.contract);
      if (BigInt(i.expiresAt) <= v.ledgerTime + 60n) {
        await store.setIntent(i.id, { status: "abandoned", reason: "DRAFT_EXPIRED" });
        throw new CreditError("DRAFT_EXPIRED", "This draft's deadline has passed. Draft a new intent.");
      }
      const g = await grantFor(a.id, i.grantRow);
      const chainGrant = g ? await credit.grant(a.contract, g.grantId!) : null;
      try {
        return xdr(await credit.openIntentTx(owner, a.contract, {
          digest: i.digest, recipient: i.recipient, target: BigInt(i.amount), expiresAt: BigInt(i.expiresAt),
          grantId: g?.grantId ?? null, grantRevision: chainGrant?.revision ?? 0, accountRevision: v.policy.revision,
        }));
      } catch (e) {
        // The contract refused these terms outright: keep the draft as a receipt, closed.
        if (e instanceof CreditError && e.code !== "SIMULATION_FAILED") await store.setIntent(i.id, { status: "abandoned", reason: e.code });
        throw e;
      }
    },

    /**
     * Confirms any step from its transaction hash: the call, its account and its intent are read from
     * the chain, never taken from the client. Records one receipt per transaction.
     */
    async confirm(owner: string, id: string, row: string, hash: string, planId?: unknown) {
      const { a, i } = await ownIntent(owner, id, row);
      const t = await confirmedCall(a.contract, hash);
      if (t.kind === "open") {
        if (Buffer.from(t.args[1]).toString("hex") !== i.digest) throw new CreditError("WRONG_TRANSACTION", "That transaction opened a different intent.");
        const onChain = await credit.intentByDigest(a.contract, i.digest);
        if (onChain === null) throw new CreditError("INTENT_NOT_FOUND", "The chain has no intent with this digest.");
        const c = (await credit.intent(a.contract, onChain))!;
        if (c.recipient !== i.recipient || c.target.toString() !== i.amount || c.expiresAt.toString() !== i.expiresAt) throw new CreditError("WRONG_TRANSACTION", "The intent on chain does not match this draft.");
        await store.setIntent(i.id, { status: i.status === "draft" || i.status === "abandoned" ? "open" : i.status, intentId: onChain, openTx: hash, reason: null });
      } else {
        if (!i.intentId) throw new CreditError("NOT_OPEN", "Confirm the opening transaction first.");
        // reserve_cash(actor, id, …) and settle_intent(actor, id) carry the actor first.
        const target = BigInt(t.kind === "reserve" || t.kind === "settle" ? t.args[1] : t.args[0]);
        if (target.toString() !== i.intentId) throw new CreditError("WRONG_TRANSACTION", "That transaction was for another intent.");
        if (t.kind === "settle") await store.setIntent(i.id, { settleTx: hash });
        if (t.kind === "cancel" || t.kind === "release") await store.setIntent(i.id, { closeTx: hash });
      }
      const amt = t.kind === "reserve" ? BigInt(t.args[2]) : t.kind === "deposit" ? BigInt(t.args[1]) : t.kind === "settle" || t.kind === "open" ? BigInt(i.amount) : null;
      const p = typeof planId === "string" && /^[0-9a-f-]{36}$/.test(planId) ? await store.plan(i.id, planId) : null;
      await store.addReceipt({ intentRow: i.id, kind: t.kind, txHash: hash, amount: amt, ledger: t.ledger, by: t.source === owner ? "owner" : t.source, planId: p?.id ?? null });
      const out = await view(a.contract, (await store.intent(a.id, i.id))!);
      if (!(p && p.status === "approved" && out.chain?.phase === "FUNDED")) return out;
      await store.setPlan(p.id, "completed");
      return view(a.contract, (await store.intent(a.id, i.id))!);
    },

    /** Reserve cash already in the account. Capped at what this intent can use and still settle. */
    async reserveTx(owner: string, id: string, row: string, value?: unknown) {
      writable();
      const { a, i } = await ownIntent(owner, id, row);
      const [c, v] = await Promise.all([live(a.contract, i), credit.account(a.contract)]);
      if (phase(c) === "EXPIRED" || c.state !== "Open") throw new CreditError("INTENT_CLOSED", "This intent no longer takes funds.");
      const usable = treasuryUsable({ row: i.id, target: c.target, reserved: c.reserved, delegated: c.grantId !== null, expiresAt: c.expiresAt }, { balance: v.balance, reserved: v.reserved, floor: v.policy.floor });
      const need = c.target - c.reserved;
      const raw = value === undefined || value === null || value === "" ? (need < usable ? need : usable) : amount(value);
      if (raw <= 0n) throw new CreditError("INSUFFICIENT_FREE_CASH", "The account has no free cash above its floor to reserve.");
      if (raw > need) throw new CreditError("OVER_RESERVE", `This intent needs only ${fromRaw(need)} USDC more.`);
      if (raw > usable) throw new CreditError("INSUFFICIENT_FREE_CASH", `Only ${fromRaw(usable)} USDC is free${c.grantId !== null ? " above the protected floor" : ""}.`);
      return { xdr: xdr(await credit.reserveCashTx(owner, a.contract, c.id, raw, digest(`reserve:${i.id}:${Date.now()}`))), amount: fromRaw(raw) };
    },

    /** New USDC from the owner's wallet straight into this intent's reservation. Never more than it needs. */
    async depositTx(owner: string, id: string, row: string, value?: unknown) {
      writable();
      const { a, i } = await ownIntent(owner, id, row);
      const c = await live(a.contract, i);
      if (phase(c) === "EXPIRED" || c.state !== "Open") throw new CreditError("INTENT_CLOSED", "This intent no longer takes funds.");
      const need = c.target - c.reserved;
      const raw = value === undefined || value === null || value === "" ? need : amount(value);
      if (raw <= 0n || need === 0n) throw new CreditError("OVER_RESERVE", "This intent is already fully funded.");
      if (raw > need) throw new CreditError("OVER_RESERVE", `This intent needs only ${fromRaw(need)} USDC more.`);
      if (raw > (await credit.usdcBalance(owner))) throw new CreditError("INSUFFICIENT_WALLET_USDC", "Your wallet holds less USDC than that.");
      return { xdr: xdr(await credit.depositForIntentTx(owner, a.contract, c.id, raw, digest(`deposit:${i.id}:${Date.now()}`))), amount: fromRaw(raw) };
    },

    /**
     * A fresh, immutable funding quote: cash first, then the owner's wallet, then at most one borrow leg.
     * Each call is a new revision with its own hash; it reserves and borrows nothing.
     */
    async plan(owner: string, id: string, row: string, router: Router, prefs: { useTreasury?: unknown; useWallet?: unknown } = {}) {
      const { a, i } = await ownIntent(owner, id, row);
      const [c, v, wallet, holds] = await Promise.all([live(a.contract, i), credit.account(a.contract), credit.usdcBalance(owner), store.planHolds(env, owner, a.id, i.id)]);
      if (c.state !== "Open" || phase(c) === "EXPIRED") throw new CreditError("INTENT_CLOSED", "This intent no longer takes funds.");
      const input = {
        intent: { row: i.id, target: c.target, reserved: c.reserved, delegated: c.grantId !== null, expiresAt: c.expiresAt },
        account: { balance: v.balance, reserved: v.reserved, floor: v.policy.floor }, walletUsdc: wallet, holds: { treasury: holds.treasury, wallet: holds.wallet },
        prefs: { useTreasury: prefs.useTreasury !== false, useWallet: prefs.useWallet !== false },
      };
      const need = borrowNeed(input);
      const routes = need > 0n ? await router(need) : [];
      const p: Plan = plan({ ...input, routes });
      const quote = { ...planJson(p), observed: { ledgerTime: Number(c.ledgerTime), balance: v.balance.toString(), reserved: v.reserved.toString(), floor: v.policy.floor.toString(), walletUsdc: wallet.toString(), heldForOtherPlans: { treasury: holds.treasury.toString(), wallet: holds.wallet.toString(), plans: holds.plans } } };
      return planView(await store.addPlan({ intentRow: i.id, hash: planHash(p), quote, expiresAt: new Date(Date.now() + PLAN_TTL_MS) }));
    },

    /** Records which option the owner chose for this exact plan revision. Not a signature, not a loan. */
    async approve(owner: string, id: string, row: string, planId: string, hash: unknown, option: unknown) {
      const { i } = await ownIntent(owner, id, row);
      const p = await store.plan(i.id, planId);
      if (!p) throw new CreditError("NOT_FOUND", "No such plan.");
      if (p.status !== "quoted") throw new CreditError("PLAN_CLOSED", "This plan is no longer open. Ask for a fresh one.");
      if (Date.parse(p.expiresAt) <= Date.now()) throw new CreditError("QUOTE_EXPIRED", "This quote expired. Ask for a fresh one.");
      if (hash !== p.hash) throw new CreditError("PLAN_CHANGED", "The plan changed since you reviewed it. Review the new one.");
      const opt = (p.quote.options as { id: string; executable: boolean; uncovered: string }[]).find((x) => x.id === option);
      if (!opt) throw new CreditError("INVALID_INPUT", "That option is not in this plan.");
      if (!opt.executable || opt.uncovered !== "0") throw new CreditError("NOT_EXECUTABLE", "That option cannot fully fund this intent in Equora now.");
      const approved = await store.approvePlan(p.id, p.hash, opt.id);
      if (!approved) throw new CreditError("PLAN_CLOSED", "This plan is no longer open. Ask for a fresh one.");
      return planView(approved);
    },

    /**
     * Settles a funded intent. Delegated: claimed once, then signed by the grant's own key, only
     * `settle_intent` for this intent, with no owner signature. Owner-only: an unsigned transaction.
     */
    async settle(owner: string, id: string, row: string) {
      const { a, i: raw } = await ownIntent(owner, id, row);
      const { row: i, chain } = await sync(a.contract, raw);
      if (!chain) throw new CreditError("NOT_OPEN", "Open this intent on chain first.");
      if (i.status === "settled") return view(a.contract, i);
      if (chain.state !== "Open") throw new CreditError("INTENT_CLOSED", "This intent is closed.");
      if (chain.blocker !== "OK") throw new CreditError(chain.blocker, `The account would refuse: ${chain.blocker}`);
      if (chain.grantId === null) {
        writable();
        return { xdr: xdr(await credit.ownerSettleTx(owner, a.contract, chain.id)) };
      }
      if (!o.flags.delegatePayments) throw new CreditError("DELEGATE_PAYMENTS_DISABLED", "Delegate signing is switched off on this deployment.");
      if (env === "mainnet" && !o.flags.mainnetWrites) throw new CreditError("MAINNET_WRITES_DISABLED", "Mainnet account changes are switched off for this pilot.");
      const g = await grantFor(a.id, i.grantRow);
      if (!g || g.grantId !== chain.grantId) throw new CreditError("GRANT_MISMATCH", "This intent's grant is not on record.");
      const sealed = await store.sealedSecret(g.id);
      if (!sealed) throw new CreditError("GRANT_REVOKED", "The grant is revoked; release the intent instead.");
      if (!(await store.claimSettlement(i.id))) return view(a.contract, (await store.intent(a.id, i.id))!);
      try {
        const sent = await credit.delegateIntent({
          call: "settle_intent", contract: a.contract, grantId: g.grantId, intentId: chain.id, sealedSecret: sealed, key: o.key(),
          onSubmitted: async (hash) => { await store.setIntent(i.id, { settleTx: hash }); },
        });
        if (sent.status === "CONFIRMED") {
          await store.addReceipt({ intentRow: i.id, kind: "settle", txHash: sent.hash, amount: chain.target, ledger: sent.ledger, by: g.delegate });
          await store.setIntent(i.id, { status: "settled" });
        } else await store.setIntent(i.id, { status: "unknown", reason: "SETTLEMENT_UNCONFIRMED" });
      } catch (e) {
        const code = e instanceof CreditError ? e.code : "SIGNER_ERROR";
        const current = (await store.intent(a.id, i.id))!;
        // Once a hash exists it may still land: reconcile from chain, never resubmit blindly.
        await store.setIntent(i.id, current.settleTx && code !== "TX_REJECTED" ? { status: "unknown", reason: code } : { status: "open", reason: code });
      }
      return view(a.contract, (await store.intent(a.id, i.id))!);
    },

    /**
     * Ties the owner's own CCTP transfer to this intent's approved plan. The caller looks the transfer up
     * for the signed-in owner; here it must pay this owner's Stellar wallet, come from the chain the
     * approved plan's bridge leg names, and the plan must still be the approved one.
     */
    async linkBridge(owner: string, id: string, row: string, planId: unknown, t: BridgeTransfer | null) {
      const { a, i } = await ownIntent(owner, id, row);
      if (!t || t.stellarAddress !== owner) throw new CreditError("NOT_FOUND", "No such transfer for your wallets.");
      const p = typeof planId === "string" && /^[0-9a-f-]{36}$/.test(planId) ? await store.plan(i.id, planId) : null;
      if (!p || p.status !== "approved") throw new CreditError("PLAN_CLOSED", "Approve a plan with a bridge step first.");
      const leg = bridgeLeg(p);
      if (!leg) throw new CreditError("NO_BRIDGE_LEG", "The approved plan has no bridge step.");
      if (BRIDGE_DIRECTION[leg.routeId] !== t.direction) throw new CreditError("WRONG_DIRECTION", "That transfer does not come from the chain this plan bridges from.");
      await store.addIntentBridge({ intentRow: i.id, planId: p.id, transferId: t.id, direction: BRIDGE_DIRECTION[leg.routeId]! });
      return view(a.contract, i);
    },

    /**
     * The bridge steps of an intent, each with its transfer's state as the bridge worker verified it. A
     * transfer that arrived becomes one `bridge` receipt under its plan: the owner's USDC is now in their
     * Stellar wallet, held for this plan until they deposit it.
     */
    async bridges(owner: string, id: string, row: string, lookup: (transferId: string) => Promise<BridgeTransfer | null>) {
      const { i } = await ownIntent(owner, id, row);
      const out = [];
      for (const b of await store.intentBridges(i.id)) {
        const t = await lookup(b.transferId);
        if (!t) continue;
        const net = t.amount !== null ? (BigInt(t.amount) - BigInt(t.fee ?? 0)) * 10n : null;
        if (t.state === "COMPLETE" && t.mintTx && net !== null)
          await store.addReceipt({ intentRow: i.id, kind: "bridge", txHash: t.mintTx, amount: net, ledger: null, by: "owner", planId: b.planId });
        out.push({ transfer: t.id, plan: b.planId, direction: t.direction, state: t.state, burnTx: t.burnTx, mintTx: t.mintTx, error: t.error, arrived: net === null ? null : fromRaw(net), createdAt: b.createdAt });
      }
      return out;
    },

    /** The owner closes an unsettled intent: reservation and budget return. Never gated. */
    async cancelTx(owner: string, id: string, row: string) {
      const { a, i } = await ownIntent(owner, id, row);
      if (i.status === "draft") return { intent: await view(a.contract, (await store.setIntent(i.id, { status: "abandoned", reason: "OWNER_CANCELLED" }))!), xdr: null };
      const c = await live(a.contract, i);
      if (c.state !== "Open") throw new CreditError("INTENT_CLOSED", "This intent is already closed.");
      return { intent: null, xdr: xdr(await credit.cancelIntentTx(owner, a.contract, c.id)) };
    },
    /** Anyone may release an intent that can no longer settle; here the owner signs. Never gated. */
    async releaseTx(owner: string, id: string, row: string) {
      const { a, i } = await ownIntent(owner, id, row);
      const c = await live(a.contract, i);
      if (c.state !== "Open") throw new CreditError("INTENT_CLOSED", "This intent is already closed.");
      return { xdr: xdr(await credit.releaseIntentTx(owner, a.contract, c.id)) };
    },
  };
  return svc;
}
export type IntentService = ReturnType<typeof createIntentService>;
