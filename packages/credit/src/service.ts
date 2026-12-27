/**
 * Credit-account workflows. Owner actions return unsigned transactions and are confirmed only by reading
 * the chain afterwards. Delegate payments go through `requestPayment`: idempotent, previewed against the
 * contract first, recorded before signing, and signed only by the grant's own sealed key.
 */
import { Keypair, scValToNative } from "@stellar/stellar-sdk";
import { ACT, actionBits, actionList, CreditError, type GrantAction, digest, fromRaw, sealSecret, testnetFriendbot, toRaw, validAccount, validContract, type Credit, type GrantTerms } from "./index";
import { SHORTFALL_CODES, rank, shortfall, type FundingRoute } from "./funding";
import { createIntentService } from "./intents";
import type { CreditEnv, CreditStore, PaymentRow, ProposalRow } from "./store";

/** Reads funding routes for a net shortfall. Supplied by the app, which knows the owner's linked wallets. */
export type Router = (net: bigint) => Promise<FundingRoute[]>;
const PROPOSAL_TTL_MS = 10 * 60_000;

export interface Flags {
  /** Owner writes on mainnet. Off by default; testnet needs no flag. */
  mainnetWrites: boolean;
  /** Payments signed by delegate keys. Off by default everywhere. */
  delegatePayments: boolean;
}

const DAY = 86_400n;
const MAX_LABEL = 40;

function label(v: unknown, what: string) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > MAX_LABEL || /[\u0000-\u001f<>]/.test(s)) throw new CreditError("INVALID_INPUT", `${what} must be 1-${MAX_LABEL} plain characters.`);
  return s;
}
function days(v: unknown, min: number, max: number, what: string) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new CreditError("INVALID_INPUT", `${what} must be a whole number of days from ${min} to ${max}.`);
  return BigInt(n) * DAY;
}
const amount = (v: unknown) => toRaw(typeof v === "string" ? v : String(v ?? ""));
const optionalAmount = (v: unknown) => (v === null || v === undefined || v === "" ? null : amount(v));

const jsonRoute = (r: FundingRoute) => ({ ...r, netToAccount: fromRaw(r.netToAccount) });

export function createCreditService(o: { credit: Credit; store: CreditStore; env: CreditEnv; key: () => Buffer; flags: Flags }) {
  const { credit, store, env } = o;

  const writable = () => {
    if (env === "mainnet" && !o.flags.mainnetWrites) throw new CreditError("MAINNET_WRITES_DISABLED", "Mainnet account changes are switched off for this pilot.");
  };
  async function ownAccount(owner: string, id: string) {
    const a = await store.account(env, owner, id);
    if (!a) throw new CreditError("NOT_FOUND", "No such account for this wallet.");
    return a;
  }
  async function succeeded(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new CreditError("INVALID_INPUT", "That is not a Stellar transaction hash.");
    const r = await credit.confirmed(hash);
    if (!r) throw new CreditError("NOT_CONFIRMED", "The transaction is not on chain yet. Try again in a few seconds.");
    return r;
  }
  const xdr = (tx: { toXDR(): string }) => tx.toXDR();

  const grantView = async (contract: string, row: Awaited<ReturnType<CreditStore["grants"]>>[number], names: Map<string, string>) => {
    const g = row.grantId ? await credit.grant(contract, row.grantId) : null;
    return {
      id: row.id, label: row.label, delegate: row.delegate, grantId: row.grantId, createTx: row.createTx, revokeTx: row.revokeTx,
      status: g?.status === "Revoked" ? "revoked" : row.status,
      onChain: g && {
        revision: g.revision, nextSequence: g.nextSequence.toString(),
        maxPerPayment: fromRaw(g.terms.maxPerPayment), periodCap: fromRaw(g.terms.periodCap),
        lifetimeCap: g.terms.lifetimeCap === null ? null : fromRaw(g.terms.lifetimeCap),
        windowSpent: fromRaw(g.windowSpent), lifetimeSpent: fromRaw(g.lifetimeSpent), windowCommitted: fromRaw(g.windowCommitted),
        periodDays: Number(g.periodSecs / DAY), windowEndsAt: Number(g.windowEndsAt), validUntil: Number(g.terms.validUntil),
        expired: g.ledgerTime >= g.terms.validUntil,
        recipients: g.terms.recipients.map((a) => ({ address: a, label: names.get(a) ?? null })),
        /** What the delegate may do; `flags: false` on accounts made before action flags (all allowed). */
        actions: actionList(g.terms.actions), flags: g.terms.actions !== null,
      },
    };
  };
  const paymentView = (p: PaymentRow, names: Map<string, string>) => ({
    id: p.id, grant: p.grantRow, by: p.requestedBy, recipient: p.recipient, recipientLabel: names.get(p.recipient) ?? null,
    amount: fromRaw(p.amount), memo: p.memo, status: p.status, reason: p.reason, txHash: p.txHash, sequence: p.sequence, ledger: p.ledger, at: p.createdAt,
  });

  const service = {
    env,
    flags: o.flags,
    store,
    chain: credit,
    /** The signer key, for the treasury agent's delegate calls only. Never returned by any API. */
    signerKey: o.key,
    intents: createIntentService(o),

    async list(owner: string) {
      const rows = await store.accounts(env, owner);
      return Promise.all(rows.map(async (a) => {
        const v = await credit.account(a.contract).catch(() => null);
        return { id: a.id, name: a.name, contract: a.contract, balance: v ? fromRaw(v.balance) : null, activeGrants: v?.activeGrants ?? null, paused: v?.policy.paused ?? null };
      }));
    },

    async detail(owner: string, id: string) {
      const a = await ownAccount(owner, id);
      const [v, grants, recipients, payments, actionFlags] = await Promise.all([credit.account(a.contract), store.grants(a.id), store.recipients(env, owner), store.payments(a.id), credit.wasmMatches(a.contract)]);
      const names = new Map(recipients.map((r) => [r.address, r.label]));
      return {
        id: a.id, name: a.name, contract: a.contract, deployTx: a.deployTx, env,
        chain: {
          balance: fromRaw(v.balance), spendable: fromRaw(v.spendable), floor: fromRaw(v.policy.floor), paused: v.policy.paused,
          revision: v.policy.revision, windowCap: v.policy.windowCap === null ? null : fromRaw(v.policy.windowCap),
          windowSpent: fromRaw(v.windowSpent), windowEndsAt: Number(v.windowEndsAt), periodDays: Number(v.policy.periodSecs / DAY),
          activeGrants: v.activeGrants, ledgerTime: Number(v.ledgerTime),
          // Liquidity intents: reserved cash belongs to open intents; free cash is everything else.
          intents: v.intents, reserved: fromRaw(v.reserved), free: fromRaw(v.balance - v.reserved > 0n ? v.balance - v.reserved : 0n),
          windowCommitted: fromRaw(v.windowCommitted), activeIntents: v.activeIntents,
          /** False on accounts made before per-action grants: their grants may do everything. */
          actionFlags,
        },
        grants: await Promise.all(grants.map((g) => grantView(a.contract, g, names))),
        recipients,
        payments: payments.map((p) => paymentView(p, names)),
        walletUsdc: fromRaw(await credit.usdcBalance(owner)),
        delegatePayments: o.flags.delegatePayments,
      };
    },

    // ----- Account lifecycle -----
    async draftAccount(owner: string, input: { windowCap?: unknown; floor?: unknown; periodDays?: unknown }) {
      writable();
      const tx = await credit.deployTx(owner, {
        periodSecs: days(input.periodDays ?? 30, 1, 31, "The account window"),
        windowCap: optionalAmount(input.windowCap), floor: optionalAmount(input.floor) ?? 0n,
      });
      return { xdr: xdr(tx) };
    },
    async confirmAccount(owner: string, hash: string, name: unknown) {
      const r = await succeeded(hash);
      const contract = r.returnValue ? String(scValToNative(r.returnValue)) : "";
      if (!validContract(contract)) throw new CreditError("NOT_AN_ACCOUNT", "That transaction did not create a contract.");
      // Trust nothing the client said: the code, the owner and the token must all be ours.
      const [matches, v] = await Promise.all([credit.wasmMatches(contract), credit.account(contract)]);
      if (!matches) throw new CreditError("WRONG_CODE", "That contract does not run the Equora credit account code.");
      if (v.owner !== owner) throw new CreditError("NOT_OWNER", "That account belongs to another wallet.");
      if (v.token !== credit.net.usdc) throw new CreditError("WRONG_TOKEN", "That account does not hold native USDC.");
      return store.addAccount({ env, owner, contract, name: label(name ?? "Credit account", "The account name"), deployTx: hash });
    },
    async draftDeposit(owner: string, id: string, value: unknown) {
      writable();
      const a = await ownAccount(owner, id);
      const raw = amount(value);
      if (raw > (await credit.usdcBalance(owner))) throw new CreditError("INSUFFICIENT_WALLET_USDC", "Your wallet holds less USDC than that.");
      return { xdr: xdr(await credit.depositTx(owner, a.contract, raw, digest(`deposit:${a.id}:${Date.now()}:${Math.random()}`))) };
    },
    async draftWithdraw(owner: string, id: string, value: unknown) {
      // Never blocked by the pilot switches: the owner can always take funds back.
      const a = await ownAccount(owner, id);
      return { xdr: xdr(await credit.withdrawTx(owner, a.contract, amount(value))) };
    },
    async draftPolicy(owner: string, id: string, input: { paused?: unknown; floor?: unknown; windowCap?: unknown }) {
      const a = await ownAccount(owner, id);
      const v = await credit.account(a.contract);
      const paused = input.paused === undefined ? v.policy.paused : input.paused === true;
      // Pausing is a safety action and is always allowed; loosening anything follows the write switch.
      if (!paused || input.floor !== undefined || input.windowCap !== undefined) writable();
      return { xdr: xdr(await credit.policyTx(owner, a.contract, v.policy.revision, {
        paused,
        floor: input.floor === undefined ? v.policy.floor : amount(input.floor),
        windowCap: input.windowCap === undefined ? v.policy.windowCap : optionalAmount(input.windowCap),
      })) };
    },
    /** Testnet only: trustline plus a small USDC buy, so a demo wallet can deposit. */
    async draftTestUsdc(owner: string, value: unknown) {
      return { xdr: xdr(await credit.testnetUsdcTx(owner, fromRaw(amount(value ?? "5")))) };
    },

    // ----- Grants -----
    async draftGrant(owner: string, id: string, input: {
      label?: unknown; maxPerPayment?: unknown; periodCap?: unknown; lifetimeCap?: unknown; periodDays?: unknown; validDays?: unknown;
      recipients?: unknown; actions?: unknown;
    }) {
      writable();
      const a = await ownAccount(owner, id);
      const name = label(input.label, "The agent name");
      const list = Array.isArray(input.recipients) ? input.recipients : [];
      if (!list.length || list.length > 10) throw new CreditError("INVALID_POLICY", "Name 1 to 10 vendors this agent may pay.");
      const recipients = list.map((r: any) => {
        const address = typeof r === "string" ? r : r?.address;
        if (!validAccount(address)) throw new CreditError("INVALID_RECIPIENT", "Each vendor must be a Stellar G… address.");
        if (address === owner) throw new CreditError("INVALID_RECIPIENT", "Pay yourself with a withdrawal, not a grant.");
        return { address: address as string, label: r?.label ? label(r.label, "A vendor name") : null };
      });
      if (new Set(recipients.map((r) => r.address)).size !== recipients.length) throw new CreditError("INVALID_RECIPIENT", "A vendor is listed twice.");
      const [v, flags] = await Promise.all([credit.account(a.contract), credit.wasmMatches(a.contract)]);
      // Each delegate power is granted explicitly. Without a list: direct payments and settling intents.
      const picked = input.actions === undefined ? ["pay", "settle"] : input.actions;
      if (!Array.isArray(picked) || !picked.length || picked.some((x) => !(x in ACT))) throw new CreditError("INVALID_POLICY", `Choose what the agent may do: ${Object.keys(ACT).join(", ")}.`);
      if (!flags && input.actions !== undefined) throw new CreditError("ACCOUNT_TOO_OLD", "This account was made before per-action grants. Create a new account to choose actions.");
      const terms: GrantTerms = {
        maxPerPayment: amount(input.maxPerPayment), periodCap: amount(input.periodCap), lifetimeCap: optionalAmount(input.lifetimeCap),
        validUntil: v.ledgerTime + days(input.validDays ?? 30, 1, 366, "The grant length"), recipients: recipients.map((r) => r.address),
        actions: flags ? actionBits(picked as GrantAction[]) : null,
      };
      if (terms.actions !== null && (terms.actions & (ACT.open | ACT.reserve)) && !(terms.actions & ACT.settle)) throw new CreditError("INVALID_POLICY", "An agent that opens or reserves for intents must also be allowed to settle them.");
      if (terms.periodCap < terms.maxPerPayment) throw new CreditError("INVALID_POLICY", "The period cap must be at least the per-payment cap.");
      if (terms.lifetimeCap !== null && terms.lifetimeCap < terms.maxPerPayment) throw new CreditError("INVALID_POLICY", "The lifetime cap must be at least the per-payment cap.");

      // A fresh key per grant. It can only ever do what this grant allows, and only until revoked.
      const delegate = Keypair.random();
      if (env === "testnet") await testnetFriendbot(delegate.publicKey());
      else throw new CreditError("MAINNET_DELEGATE_FUNDING", "Mainnet delegates need XLM for fees; not part of this pilot.");
      const tx = await credit.createGrantTx(owner, a.contract, delegate.publicKey(), days(input.periodDays ?? 30, 1, 31, "The grant window"), v.ledgerTime, terms);
      const row = await store.addPendingGrant(a.id, name, delegate.publicKey(), sealSecret(delegate.secret(), o.key()));
      for (const r of recipients) if (r.label) await store.addRecipient(env, owner, r.label, r.address);
      return { grant: row!.id, delegate: row!.delegate, xdr: xdr(tx) };
    },
    async confirmGrant(owner: string, id: string, grantRow: string, hash: string) {
      const a = await ownAccount(owner, id);
      const row = await store.grant(a.id, grantRow);
      if (!row) throw new CreditError("NOT_FOUND", "No such grant draft.");
      if (row.status !== "pending") return row;
      const r = await succeeded(hash);
      const grantId = r.returnValue ? Number(scValToNative(r.returnValue)) : NaN;
      const g = Number.isInteger(grantId) ? await credit.grant(a.contract, grantId) : null;
      if (!g || g.delegate !== row.delegate) throw new CreditError("GRANT_MISMATCH", "That transaction did not create this grant.");
      return store.activateGrant(row.id, grantId, hash);
    },
    async draftRevoke(owner: string, id: string, grantRow: string) {
      // Revocation is a safety action and is never gated.
      const a = await ownAccount(owner, id);
      const row = await store.grant(a.id, grantRow);
      if (!row?.grantId) throw new CreditError("NOT_FOUND", "No such grant.");
      const g = await credit.grant(a.contract, row.grantId);
      if (!g) throw new CreditError("GRANT_NOT_FOUND", "The grant is not on chain.");
      if (g.status === "Revoked") throw new CreditError("GRANT_REVOKED", "Already revoked.");
      return { xdr: xdr(await credit.revokeGrantTx(owner, a.contract, row.grantId, g.revision)) };
    },
    async confirmRevoke(owner: string, id: string, grantRow: string, hash: string) {
      const a = await ownAccount(owner, id);
      const row = await store.grant(a.id, grantRow);
      if (!row?.grantId) throw new CreditError("NOT_FOUND", "No such grant.");
      await succeeded(hash);
      const g = await credit.grant(a.contract, row.grantId);
      if (g?.status !== "Revoked") throw new CreditError("NOT_REVOKED", "The chain still shows this grant as active.");
      return store.revokeGrant(row.id, hash);
    },

    // ----- Delegate payments -----
    async preview(owner: string, id: string, grantRow: string, recipient: unknown, value: unknown) {
      const a = await ownAccount(owner, id);
      const row = await store.grant(a.id, grantRow);
      if (!row?.grantId) throw new CreditError("NOT_FOUND", "No such grant.");
      if (!validAccount(recipient)) throw new CreditError("INVALID_RECIPIENT", "The vendor must be a Stellar G… address.");
      const r = await credit.preview(a.contract, row.grantId, recipient, amount(value));
      return { code: r.code, ok: r.code === "OK" };
    },

    /**
     * Records the request (idempotent by key) and previews it against the contract. A refusal is a
     * receipt too. With `execute`, a request that passes is signed and submitted at once with the
     * grant's key; without it, the request waits for the owner to approve it (`awaiting_owner`).
     */
    async requestPayment(owner: string, id: string, input: { grant: unknown; recipient: unknown; amount: unknown; memo?: unknown; idempotencyKey: unknown; by: "owner" | "agent" }, opts: { execute?: boolean } = {}) {
      const a = await ownAccount(owner, id);
      const row = await store.grant(a.id, String(input.grant ?? ""));
      if (!row?.grantId || row.status === "pending") throw new CreditError("NOT_FOUND", "No such grant.");
      if (!validAccount(input.recipient)) throw new CreditError("INVALID_RECIPIENT", "The vendor must be a Stellar G… address.");
      const key = typeof input.idempotencyKey === "string" && /^[\w-]{8,80}$/.test(input.idempotencyKey) ? input.idempotencyKey : null;
      if (!key) throw new CreditError("INVALID_INPUT", "A payment needs an idempotency key of 8-80 letters, digits, - or _.");
      const memo = input.memo ? label(input.memo, "The memo") : null;
      const raw = amount(input.amount);

      const { row: p, created } = await store.addPayment({ accountId: a.id, grantRow: row.id, key, by: input.by, recipient: input.recipient, amount: raw, memo });
      if (!created) return this.reconcile(a.id, p);
      const check = await credit.preview(a.contract, row.grantId, input.recipient, raw);
      // Every rule passes but the cash is short: keep the request so the owner can fund it.
      if (SHORTFALL_CODES.has(check.code)) return store.setPayment(p.id, { status: "needs_funds", reason: check.code });
      if (check.code !== "OK") return store.setPayment(p.id, { status: "refused", reason: check.code });
      if (opts.execute === false) return store.setPayment(p.id, { status: "awaiting_owner" });
      return this.execute(owner, id, p.id);
    },

    /** Signs and submits one recorded request with its grant's key, after checking it again on chain. */
    async execute(owner: string, id: string, paymentId: string) {
      const a = await ownAccount(owner, id);
      const p = await store.payment(a.id, paymentId);
      if (!p) throw new CreditError("NOT_FOUND", "No such payment.");
      if (!["created", "awaiting_owner", "needs_funds"].includes(p.status)) return this.reconcile(a.id, p);
      const row = (await store.grants(a.id)).find((g) => g.id === p.grantRow);
      if (!row?.grantId) return store.setPayment(p.id, { status: "refused", reason: "GRANT_NOT_FOUND" });
      const raw = BigInt(p.amount);
      // The world may have moved since the preview: check the live contract state once more.
      const check = await credit.preview(a.contract, row.grantId, p.recipient, raw);
      if (SHORTFALL_CODES.has(check.code)) return store.setPayment(p.id, { status: "needs_funds", reason: check.code });
      if (check.code !== "OK") return store.setPayment(p.id, { status: "refused", reason: check.code });
      if (!o.flags.delegatePayments) return store.setPayment(p.id, { status: "refused", reason: "DELEGATE_PAYMENTS_DISABLED" });
      if (env === "mainnet" && !o.flags.mainnetWrites) return store.setPayment(p.id, { status: "refused", reason: "MAINNET_WRITES_DISABLED" });

      if (!(await store.claimPayment(p.id))) return store.payment(a.id, p.id);
      const sealed = await store.sealedSecret(row.id);
      if (!sealed) return store.setPayment(p.id, { status: "refused", reason: "GRANT_REVOKED" });
      try {
        const sent = await credit.delegatePay({
          contract: a.contract, grantId: row.grantId, sealedSecret: sealed, key: o.key(), recipient: p.recipient, amount: raw,
          requestId: digest(`${a.id}:${p.id}`),
          onSubmitted: async (hash, sequence) => { await store.setPayment(p.id, { status: "submitted", txHash: hash, sequence }); },
        });
        return store.setPayment(p.id, { status: sent.status === "CONFIRMED" ? "confirmed" : "unknown", ledger: sent.ledger });
      } catch (e) {
        const code = e instanceof CreditError ? e.code : "SIGNER_ERROR";
        const current = await store.payment(a.id, p.id);
        // Once a hash exists the payment may still land; leave it for reconciliation rather than calling it failed.
        if (current?.txHash && code !== "TX_REJECTED") return store.setPayment(p.id, { status: "unknown", reason: code });
        return store.setPayment(p.id, { status: current?.txHash ? "failed" : "refused", reason: code });
      }
    },

    /** The owner declines a request that is waiting for approval. */
    async cancel(owner: string, id: string, paymentId: string) {
      const a = await ownAccount(owner, id);
      const p = await store.cancelPayment(a.id, paymentId);
      if (!p) throw new CreditError("NOT_CANCELLABLE", "Only a request waiting for your approval can be cancelled.");
      return p;
    },

    // ----- Shortfall funding -----

    /**
     * The funding proposal for a payment waiting on funds: the exact net shortfall read from chain now,
     * and every route compared. Reuses an open, unexpired proposal; never borrows or reserves anything.
     */
    async fundingProposal(owner: string, id: string, paymentId: string, router: Router) {
      const a = await ownAccount(owner, id);
      const p = await store.payment(a.id, paymentId);
      if (!p) throw new CreditError("NOT_FOUND", "No such payment.");
      if (p.status !== "needs_funds") throw new CreditError("NOT_SHORT", "This payment is not waiting for funds.");
      const open = await store.openProposal(p.id);
      if (open && Date.parse(open.expiresAt) > Date.now()) return this.proposalView(open);
      if (open) await store.setProposal(open.id, "expired");
      const v = await credit.account(a.contract);
      const net = shortfall(BigInt(p.amount), v.balance, v.policy.floor);
      if (net === 0n) throw new CreditError("NOT_SHORT", "The account now holds enough. Approve the payment to send it.");
      const routes = rank(await router(net));
      return this.proposalView(await store.addProposal({ accountId: a.id, paymentId: p.id, shortfall: net, routes: routes.map(jsonRoute), expiresAt: new Date(Date.now() + PROPOSAL_TTL_MS) }));
    },
    proposalView: (r: ProposalRow) => ({
      id: r.id, payment: r.paymentId, shortfall: fromRaw(r.shortfall), status: r.status, chosen: r.chosen, fundTx: r.fundTx, expiresAt: r.expiresAt, routes: r.routes,
      note: "A comparison for you to review. Nothing is borrowed or reserved until you sign it yourself.",
    }),
    /** The owner funds the shortfall from their own Stellar wallet: an exact deposit, for them to sign. */
    async proposalDeposit(owner: string, id: string, proposalId: string) {
      writable();
      const a = await ownAccount(owner, id);
      const r = await store.proposal(a.id, proposalId);
      if (!r || r.status !== "open") throw new CreditError("PROPOSAL_CLOSED", "This proposal is no longer open.");
      if (Date.parse(r.expiresAt) <= Date.now()) throw new CreditError("QUOTE_EXPIRED", "This proposal expired. Ask for a fresh one.");
      const p = (await store.payment(a.id, r.paymentId))!;
      const v = await credit.account(a.contract);
      // Recomputed now: never more than what this payment still needs.
      const net = shortfall(BigInt(p.amount), v.balance, v.policy.floor);
      if (net === 0n) throw new CreditError("NOT_SHORT", "The account already holds enough.");
      if (net > (await credit.usdcBalance(owner))) throw new CreditError("INSUFFICIENT_WALLET_USDC", "Your wallet holds less USDC than the shortfall.");
      return { xdr: xdr(await credit.depositTx(owner, a.contract, net, digest(`topup:${r.id}`))), amount: fromRaw(net) };
    },
    /** Marks a proposal funded once the chain shows the account can now cover the payment. */
    async proposalFunded(owner: string, id: string, proposalId: string, hash: string, chosen = "wallet") {
      const a = await ownAccount(owner, id);
      const r = await store.proposal(a.id, proposalId);
      if (!r) throw new CreditError("NOT_FOUND", "No such proposal.");
      if (r.status === "funded") return this.proposalView(r);
      await succeeded(hash);
      const p = (await store.payment(a.id, r.paymentId))!;
      const v = await credit.account(a.contract);
      if (shortfall(BigInt(p.amount), v.balance, v.policy.floor) > 0n) throw new CreditError("STILL_SHORT", "The account still holds too little for this payment.");
      return this.proposalView((await store.setProposal(r.id, "funded", { chosen, fundTx: hash }))!);
    },
    async declineProposal(owner: string, id: string, proposalId: string) {
      const a = await ownAccount(owner, id);
      const r = await store.proposal(a.id, proposalId);
      if (!r || r.status !== "open") throw new CreditError("PROPOSAL_CLOSED", "This proposal is no longer open.");
      await store.cancelPayment(a.id, r.paymentId);
      return this.proposalView((await store.setProposal(r.id, "declined"))!);
    },

    /** Settles a submitted or unknown payment from the chain. */
    /**
     * Settle a submitted or unknown payment from chain. The delegate's transaction is valid for 120 s,
     * so once it is ten minutes old and still not found, well inside the RPC's day of history, it can
     * never land and is failed. Older than that, not found proves nothing: it stays unknown.
     */
    async reconcile(accountId: string, p: PaymentRow, attempts = 40) {
      if (!p.txHash || !["submitted", "unknown"].includes(p.status)) return p;
      try {
        const r = await credit.confirmed(p.txHash, attempts);
        if (r) return store.setPayment(p.id, { status: "confirmed", ledger: r.ledger });
        const age = Date.now() - new Date(p.updatedAt).getTime();
        return age > 10 * 60_000 && age < 12 * 3_600_000 ? store.setPayment(p.id, { status: "failed", reason: "NOT_ON_CHAIN" }) : p;
      } catch { return store.setPayment(p.id, { status: "failed", reason: "TX_FAILED" }); }
    },
    async payment(owner: string, id: string, paymentId: string) {
      const a = await ownAccount(owner, id);
      const p = await store.payment(a.id, paymentId);
      if (!p) throw new CreditError("NOT_FOUND", "No such payment.");
      return this.reconcile(a.id, p);
    },
  };
  return service;
}
export type CreditService = ReturnType<typeof createCreditService>;
