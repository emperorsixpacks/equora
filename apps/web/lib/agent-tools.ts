import "server-only";
import type { Address } from "viem";
import { fromRaw } from "../../../packages/credit/src/index";
import type { CreditService } from "../../../packages/credit/src/service";
import type { Card, Params, Tool } from "./agent";
import { fundingRouter } from "./funding";
import { monitor } from "./monitor";

type Detail = Awaited<ReturnType<CreditService["detail"]>>;
type IntentV = Awaited<ReturnType<CreditService["intents"]["get"]>>;
const AMOUNT = "^\\d{1,12}(\\.\\d{1,7})?$";
const id = (prefix: string, description: string) => ({ type: "string" as const, description, pattern: `^${prefix}\\d{1,3}$`, maxLength: 4 });
const params = (properties: Params["properties"], required: string[] = Object.keys(properties)): Params =>
  ({ type: "object", properties, required, additionalProperties: false });
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const day = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
/** Timestamps arrive as Date objects or ISO strings; compare them as times, never as text. */
const time = (v: unknown) => new Date(v as string).getTime();

/** Plain words for contract and service codes, shared with the UI. */
const WHY: Record<string, string> = {
  PER_PAYMENT_LIMIT: "over the grant's per-payment cap", PERIOD_LIMIT: "over the grant's cap for this window",
  LIFETIME_LIMIT: "over the grant's lifetime cap", ACCOUNT_PERIOD_LIMIT: "over the account's shared cap for this window",
  RECIPIENT_NOT_ALLOWED: "vendor not on this grant", PROTECTED_BALANCE: "would dip into the protected balance",
  INSUFFICIENT_FUNDS: "the account holds too little USDC", GRANT_REVOKED: "grant revoked", GRANT_EXPIRED: "grant expired",
  ACCOUNT_PAUSED: "account paused", DELEGATE_PAYMENTS_DISABLED: "agent payments are switched off on this server",
  RECIPIENT_TRUSTLINE_MISSING: "vendor has no USDC trustline",
  NOT_FULLY_FUNDED: "not fully funded yet", INTENT_EXPIRED: "past its deadline", INTENT_CLOSED: "already closed",
  STALE_POLICY: "the grant or account policy changed since it opened", INSUFFICIENT_FREE_CASH: "no free cash outside other reservations",
  EXPIRY_TOO_LATE: "the deadline is past the grant's budget window", UNAUTHORIZED: "not this intent's settler", OVER_RESERVE: "more than the intent needs",
};
const why = (code: string | null) => (code ? WHY[code] ?? code : "");
const SHORTFALL = new Set(["INSUFFICIENT_FUNDS", "PROTECTED_BALANCE"]);
/** Monitor findings that need the owner to resume or settle something. */
const RECOVERY = new Set(["payment-unsettled", "payment-interrupted", "funded-not-paid", "blocked", "slow"]);

/**
 * Every ID the model may use, assigned here from the owner's own records in a stable order. The model
 * never sees or supplies an address, an account UUID or another wallet's data.
 */
async function scope(svc: CreditService, owner: string) {
  // The five newest accounts, newest first (A1).
  const list = (await svc.list(owner)).slice(-5).reverse();
  const details: Detail[] = await Promise.all(list.map((a) => svc.detail(owner, a.id)));
  const accounts = new Map<string, Detail>();
  const grants = new Map<string, { account: Detail; grant: Detail["grants"][number] }>();
  const vendors = new Map<string, { address: string; label: string | null }>();
  const vendorId = new Map<string, string>();
  const payments = new Map<string, { account: Detail; payment: Detail["payments"][number] }>();
  const intents = new Map<string, { account: Detail; intent: IntentV }>();
  details.forEach((d, i) => {
    accounts.set(`A${i + 1}`, d);
    for (const g of d.grants) {
      grants.set(`G${grants.size + 1}`, { account: d, grant: g });
      for (const r of g.onChain?.recipients ?? []) if (!vendorId.has(r.address)) {
        const v = `V${vendors.size + 1}`;
        vendors.set(v, r); vendorId.set(r.address, v);
      }
    }
  });
  // Newest first, across accounts.
  details.flatMap((d) => d.payments.map((p) => ({ account: d, payment: p })))
    .sort((a, b) => time(b.payment.at) - time(a.payment.at)).slice(0, 20)
    .forEach((p, i) => payments.set(`P${i + 1}`, p));
  // The five newest intents per account, newest first across accounts (I1). One account's failed
  // read leaves its intents out of scope (they cannot be acted on) rather than failing the run.
  const lists = await Promise.all(details.map(async (d) => (d.chain.intents ? await svc.intents.list(owner, d.id, 5).catch(() => []) : []).map((intent) => ({ account: d, intent }))));
  lists.flat().sort((a, b) => time(b.intent.createdAt) - time(a.intent.createdAt)).slice(0, 20)
    .forEach((x, i) => intents.set(`I${i + 1}`, x));
  const idOf = <T>(m: Map<string, T>, pred: (v: T) => boolean) => [...m].find(([, v]) => pred(v))?.[0];
  return { accounts, grants, vendors, vendorId, payments, intents, idOf };
}

/** IDs and names only, so the model never has to guess which ID is which. No addresses. */
function directory(s: Awaited<ReturnType<typeof scope>>) {
  return {
    accounts: [...s.accounts].map(([k, d]) => ({ account: k, name: d.name })),
    grants: [...s.grants].map(([k, { account, grant }]) => ({
      grant: k, agent: grant.label, account: s.idOf(s.accounts, (x) => x === account), status: grant.status === "active" && grant.onChain?.expired ? "expired" : grant.status,
      vendors: (grant.onChain?.recipients ?? []).map((r) => ({ vendor: s.vendorId.get(r.address), name: r.label ?? short(r.address) })),
    })),
    intents: [...s.intents].map(([k, { intent: i }]) => ({ intent: k, amount: i.amount, purpose: i.purpose, phase: i.chain?.phase ?? i.status.toUpperCase() })),
  };
}

export async function agentTools(o: { svc: CreditService; owner: string; base: Address; solana?: string; runKey: string }): Promise<{ tools: Tool[]; context: string }> {
  const s = await scope(o.svc, o.owner);
  const tools = buildTools(o, s);
  return { tools, context: JSON.stringify(directory(s)) };
}

type Proposal = Awaited<ReturnType<CreditService["fundingProposal"]>>;
type RouteView = { id: string; label: string; settlement: string; blockers: string[]; fees: string; borrowApy: number | null; interest30d: string | null; inApp: boolean };
function proposalCard(p: Proposal, accountId: string, paymentId: string): Card {
  const routes = p.routes as RouteView[];
  return {
    type: "FUNDING_PROPOSAL", title: `${p.shortfall} USDC short. Funding options for you to review`, accountId, paymentId, proposalId: p.id, routes,
    lines: routes.map((r) => `${r.label}: ${r.blockers.length ? `not available (${r.blockers[0]})` : "available"}`),
  };
}
const proposalFacts = (p: Proposal) => ({
  shortfallUsdc: p.shortfall, expiresAt: p.expiresAt, note: p.note,
  routes: (p.routes as RouteView[]).map((r) => ({ route: r.label, kind: r.settlement, usable: !r.blockers.length, why: r.blockers, feesUsdc: r.fees, variableApy: r.borrowApy, interest30dUsdc: r.interest30d })),
});

/** One intent as the model sees it: IDs, amounts and states, no addresses. */
function intentFacts(key: string, i: IntentV, vendor: string | undefined, grant: string | undefined) {
  return {
    intent: key, phase: i.chain?.phase ?? i.status.toUpperCase(), amountUsdc: i.amount, reservedUsdc: i.chain?.reserved ?? "0", remainingUsdc: i.chain?.remaining ?? i.amount,
    payee: vendor ?? "unlisted", grant: grant ?? "owner-only", purpose: i.purpose, deadline: new Date(i.expiresAt * 1000).toISOString(),
    settleBlockedBy: i.chain && i.chain.blocker !== "OK" ? why(i.chain.blocker) : null, settled: i.status === "settled", by: i.by,
    steps: i.receipts.map((r) => `${r.kind}${r.amount ? ` ${r.amount}` : ""}`),
  };
}
function intentCard(i: IntentV, accountId: string, title?: string): Card {
  const phase = i.chain?.phase ?? i.status.toUpperCase();
  return {
    type: i.status === "settled" ? "SETTLED" : i.status === "draft" ? "INTENT_DRAFT" : "INTENT", accountId, intentId: i.id, txHash: i.settleTx ?? undefined,
    title: title ?? `${i.amount} USDC${i.purpose ? ` for ${i.purpose}` : ""}: ${phase.toLowerCase().replaceAll("_", " ")}`,
    lines: [i.chain ? `${i.chain.reserved} of ${i.amount} reserved` : "Not open on chain yet: open it with your signature.", ...(i.chain && i.chain.blocker !== "OK" && i.status === "open" ? [`Can't settle yet: ${why(i.chain.blocker)}`] : [])],
  };
}

function buildTools(o: { svc: CreditService; owner: string; base: Address; solana?: string; runKey: string }, s: Awaited<ReturnType<typeof scope>>): Tool[] {
  const router = () => fundingRouter({ owner: o.owner, base: o.base, solana: o.solana, walletUsdc: () => o.svc.chain.usdcBalance(o.owner) });
  const aId = (d: Detail) => s.idOf(s.accounts, (x) => x === d)!;
  const gId = (gid: string) => s.idOf(s.grants, (x) => x.grant.id === gid);
  const need = <T>(m: Map<string, T>, key: string, what: string) => {
    const v = m.get(key);
    if (!v) throw Object.assign(new Error(`no ${what} ${key} for this owner`), { code: "NOT_FOUND" });
    return v;
  };
  const grantFacts = (key: string) => {
    const { account, grant: g } = need(s.grants, key, "grant");
    const c = g.onChain;
    return {
      grant: key, account: aId(account), agent: g.label, status: g.status === "active" && c?.expired ? "expired" : g.status,
      perPayment: c?.maxPerPayment, perWindow: c?.periodCap, windowDays: c?.periodDays, spentThisWindow: c?.windowSpent,
      windowEnds: c && day(c.windowEndsAt), lifetimeCap: c?.lifetimeCap ?? "none", lifetimeSpent: c?.lifetimeSpent, validUntil: c && day(c.validUntil),
      vendors: (c?.recipients ?? []).map((r) => ({ vendor: s.vendorId.get(r.address), name: r.label ?? short(r.address) })),
    };
  };
  const paymentArgs = { grant: id("G", "grant ID, e.g. G1"), vendor: id("V", "vendor ID from get_grant, e.g. V1"), amount: { type: "string" as const, description: "USDC as a plain decimal, e.g. 2 or 2.5", pattern: AMOUNT, maxLength: 20 } };
  const resolve = (a: Record<string, string>) => {
    const { account, grant } = need(s.grants, a.grant!, "grant");
    const vendor = need(s.vendors, a.vendor!, "vendor");
    return { account, grant, vendor, name: vendor.label ?? short(vendor.address) };
  };

  return [
    {
      name: "get_accounts",
      description: "The owner's Stellar credit accounts: balance, what agents can spend, protected balance, shared cap use, grants.",
      parameters: params({ account: id("A", "account ID; omit for all") }, []),
      async run(a) {
        const result = [...s.accounts].filter(([key]) => !a.account || key === a.account).map(([key, d]) => ({
          account: key, name: d.name, network: `Stellar ${d.env}`, balanceUsdc: d.chain.balance, agentsCanSpend: d.chain.paused ? "0" : d.chain.spendable,
          protected: d.chain.floor, paused: d.chain.paused, sharedCap: d.chain.windowCap ?? "none", sharedSpent: d.chain.windowSpent,
          windowEnds: day(d.chain.windowEndsAt), grants: d.grants.map((g) => ({ grant: gId(g.id), agent: g.label, status: g.status })),
        }));
        if (a.account && !result.length) throw Object.assign(new Error(`no account ${a.account} for this owner`), { code: "NOT_FOUND" });
        const first = result[0];
        const card: Card | undefined = first && {
          type: "ACCOUNT", title: `${first.name}: ${first.balanceUsdc} USDC`, accountId: s.accounts.get(first.account)!.id,
          lines: [`Agents can spend ${first.agentsCanSpend} USDC`, `${first.protected} protected`, `Shared cap ${first.sharedSpent}/${first.sharedCap} until ${first.windowEnds}`, ...(first.paused ? ["Paused"] : [])],
        };
        return { result: result.length ? result : { note: "No credit accounts yet. The owner can open one on the Accounts page." }, card, summary: `${result.length} accounts` };
      },
    },
    {
      name: "get_grant",
      description: "One agent grant: caps, what it has spent this window and in total, expiry, and the vendors (with IDs) it may pay.",
      parameters: params({ grant: id("G", "grant ID, e.g. G1") }),
      async run(a) {
        const f = grantFacts(a.grant!);
        return {
          result: f, summary: `grant ${a.grant} ${f.status}`,
          card: { type: "GRANT", title: `${f.agent} (${f.status})`, lines: [`${f.perPayment} per payment, ${f.spentThisWindow}/${f.perWindow} this window`, `Until ${f.validUntil}`, `Vendors: ${f.vendors.map((v) => v.name).join(", ")}`] },
        };
      },
    },
    {
      name: "preview_payment",
      description: "Checks, without paying, whether the contract would accept this payment from this grant right now.",
      parameters: params(paymentArgs),
      async run(a) {
        const r = resolve(a);
        const p = await o.svc.preview(o.owner, r.account.id, r.grant.id, r.vendor.address, a.amount);
        const shortfall = SHORTFALL.has(p.code);
        return {
          result: { ok: p.ok, code: p.code, meaning: why(p.code) || "would be accepted", ...(shortfall ? { next: "Every rule passes; only cash is short. If the owner asked to pay, call create_payment_request: it records the payment as waiting for funds and prepares funding options for the owner." } : {}) }, summary: `preview ${p.code}`,
          card: p.ok
            ? { type: "READY_TO_PAY", title: `${a.amount} USDC to ${r.name} fits ${r.grant.label}'s limits`, lines: ["Nothing has been paid. Ask to pay to create a request."] }
            : { type: shortfall ? "NEEDS_FUNDS" : "DENIED", title: `${a.amount} USDC to ${r.name}: ${why(p.code)}`, lines: shortfall ? ["Deposit more USDC into the account to cover it."] : [] },
        };
      },
    },
    {
      name: "create_payment_request",
      description: "Records a payment request from a grant to one of its vendors, after the contract checks it. It waits for the owner to approve; it does not pay. Only when the owner explicitly asked to pay.",
      parameters: params({ ...paymentArgs, memo: { type: "string", description: "what it is for, a few words", maxLength: 40, pattern: "^[\\w .,:'()/-]{1,40}$" } }, ["grant", "vendor", "amount"]),
      effect: "payment",
      async run(a) {
        const r = resolve(a);
        const p = (await o.svc.requestPayment(o.owner, r.account.id, {
          grant: r.grant.id, recipient: r.vendor.address, amount: a.amount, memo: a.memo, by: "agent",
          // One request per owner message: a retried message returns the same request.
          idempotencyKey: `chat-${o.runKey}`,
        }, { execute: false }))!;
        if (p.status === "needs_funds") {
          // Every rule passes but cash is short: compare funding routes for the owner. Nothing is borrowed.
          const prop = await o.svc.fundingProposal(o.owner, r.account.id, p.id, router());
          return { result: { status: "needs_funds", ...proposalFacts(prop) }, summary: `request needs funds ${prop.shortfall}`, card: proposalCard(prop, r.account.id, p.id) };
        }
        const waiting = p.status === "awaiting_owner";
        return {
          result: { status: waiting ? "waiting_for_owner_approval" : p.status, reason: why(p.reason) || undefined }, summary: `request ${p.status} ${p.reason ?? ""}`,
          card: waiting
            ? { type: "OWNER_APPROVAL_REQUIRED", title: `Pay ${fromRaw(p.amount)} USDC to ${r.name} from ${r.grant.label}?`, lines: [a.memo ? `For: ${a.memo}` : "", "Approving signs with the grant's key, within its on-chain limits."].filter(Boolean), accountId: r.account.id, paymentId: p.id }
            : p.status === "confirmed" ? { type: "PAID", title: `Paid ${fromRaw(p.amount)} USDC to ${r.name}`, lines: [], txHash: p.txHash ?? undefined }
            : { type: SHORTFALL.has(p.reason ?? "") ? "NEEDS_FUNDS" : "DENIED", title: `Refused: ${why(p.reason)}`, lines: [] },
        };
      },
    },
    {
      name: "get_payment_status",
      description: "Recent payment requests (P1 is the newest) or one of them: status, amount, vendor, refusal reason.",
      parameters: params({ payment: id("P", "payment ID; omit for the latest ten") }, []),
      async run(a) {
        const pick = a.payment ? [[a.payment, need(s.payments, a.payment, "payment")] as const] : [...s.payments].slice(0, 10);
        const result = await Promise.all(pick.map(async ([key, { account, payment }]) => {
          const fresh = (await o.svc.payment(o.owner, account.id, payment.id))!;
          return {
            payment: key, status: fresh.status, amountUsdc: payment.amount, vendor: s.vendorId.get(payment.recipient) ?? "unlisted",
            vendorName: payment.recipientLabel, grant: gId(payment.grant), reason: why(fresh.reason) || undefined, at: payment.at, paymentId: payment.id, txHash: fresh.txHash, accountId: account.id,
          };
        }));
        const one = a.payment ? result[0] : undefined;
        const card: Card | undefined = one && (one.status === "confirmed"
          ? { type: "PAID", title: `Paid ${one.amountUsdc} USDC to ${one.vendorName ?? one.vendor}`, lines: [], txHash: one.txHash ?? undefined }
          : one.status === "awaiting_owner" ? { type: "OWNER_APPROVAL_REQUIRED", title: `Waiting for you: ${one.amountUsdc} USDC to ${one.vendorName ?? one.vendor}`, lines: [], accountId: one.accountId, paymentId: one.paymentId }
          : one.status === "needs_funds" ? { type: "NEEDS_FUNDS", title: `${one.amountUsdc} USDC to ${one.vendorName ?? one.vendor} is waiting for funds`, lines: ["Ask me to compare funding routes, or use Fund it in Receipts."] }
          : ["submitted", "signing", "unknown"].includes(one.status) ? { type: "PAYMENT_PENDING", title: `${one.amountUsdc} USDC to ${one.vendorName ?? one.vendor} is on its way`, lines: [], txHash: one.txHash ?? undefined }
          : { type: "DENIED", title: `${one.amountUsdc} USDC to ${one.vendorName ?? one.vendor}: ${one.status}`, lines: one.reason ? [one.reason] : [] });
        return { result: result.map(({ paymentId, accountId, txHash, ...r }) => r), card, summary: `${result.length} payments` };
      },
    },
    {
      name: "compare_funding_routes",
      description: "For a payment ALREADY recorded and waiting on funds (for a new payment, call create_payment_request instead): the exact shortfall and every way to cover it (your wallet, native Stellar borrowing, Base or Solana borrowing bridged with CCTP), with fees, rates, risks and what blocks each. Compares only; nothing is borrowed.",
      parameters: params({ payment: id("P", "payment ID; omit for the latest payment waiting on funds") }, []),
      async run(a) {
        const pick = a.payment ? need(s.payments, a.payment, "payment") : [...s.payments.values()].find((x) => x.payment.status === "needs_funds");
        if (!pick) throw Object.assign(new Error("no payment is waiting for funds"), { code: "NOT_FOUND" });
        const prop = await o.svc.fundingProposal(o.owner, pick.account.id, pick.payment.id, router());
        return { result: proposalFacts(prop), summary: `proposal ${prop.shortfall}`, card: proposalCard(prop, pick.account.id, pick.payment.id) };
      },
    },
    {
      name: "get_liquidity_intents",
      description: "The owner's liquidity intents (I1 is the newest) or one of them: exact amount, payee, deadline, how much is reserved and missing, whether it can settle and why not, and every confirmed step.",
      parameters: params({ intent: id("I", "intent ID; omit for the newest ten") }, []),
      async run(a) {
        const pick = a.intent ? [[a.intent, need(s.intents, a.intent, "intent")] as const] : [...s.intents].slice(0, 10);
        const result = await Promise.all(pick.map(async ([key, { account, intent }]) => {
          const fresh = await o.svc.intents.get(o.owner, account.id, intent.id);
          return { key, account, fresh, facts: intentFacts(key, fresh, s.vendorId.get(fresh.recipient), fresh.grant ? gId(fresh.grant) : undefined) };
        }));
        const one = a.intent ? result[0] : undefined;
        return { result: result.length ? result.map((r) => r.facts) : { note: "No intents yet." }, card: one && intentCard(one.fresh, one.account.id), summary: `${result.length} intents` };
      },
    },
    {
      name: "draft_liquidity_intent",
      description: "Drafts an exact obligation: pay this vendor exactly this amount from this grant by a deadline. The contract checks it when the owner opens it with their own signature; drafting moves and reserves nothing. Only when the owner explicitly asked for it.",
      parameters: params({
        ...paymentArgs,
        purpose: { type: "string", description: "what it pays for, a few words, e.g. invoice INV-2048", maxLength: 40, pattern: "^[\\w .,:'()/#-]{1,40}$" },
        minutes: { type: "string", description: "minutes until the deadline, 5 to 1440; default 60", pattern: "^\\d{1,4}$", maxLength: 4 },
      }, ["grant", "vendor", "amount"]),
      effect: "payment",
      async run(a) {
        const r = resolve(a);
        const d = await o.svc.intents.draft(o.owner, r.account.id, {
          grant: r.grant.id, recipient: r.vendor.address, amount: a.amount, purpose: a.purpose, ttlMinutes: a.minutes ? Number(a.minutes) : 60, by: "agent",
          idempotencyKey: `chat-${o.runKey}`,
        });
        return {
          result: { status: "draft_waiting_for_owner", intent: "none yet: it becomes I1 in the owner's next message", amountUsdc: d.intent.amount, payee: s.vendorId.get(r.vendor.address), deadline: new Date(d.intent.expiresAt * 1000).toISOString(), next: "The owner opens it with their signature, then funds it. Offer quote_funding_plan once it is open." },
          summary: `intent draft ${d.intent.amount}`,
          card: { ...intentCard(d.intent, r.account.id, `Open an intent: ${d.intent.amount} USDC to ${r.name}${d.intent.purpose ? ` for ${d.intent.purpose}` : ""}?`), lines: [`Deadline ${new Date(d.intent.expiresAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`, `Settled by ${r.grant.label} within its limits once fully funded.`] },
        };
      },
    },
    {
      name: "quote_funding_plan",
      description: "For an OPEN intent: a deterministic plan to fund what is missing. Free treasury cash first, then the owner's Stellar wallet, then at most one secured loan (XOXNO on Stellar, Morpho on Base or Kamino on Solana via CCTP), with fees, rates, risks and excluded routes. Quotes only: nothing is reserved, moved or borrowed.",
      parameters: params({ intent: id("I", "intent ID, e.g. I1") }),
      async run(a) {
        const { account, intent } = need(s.intents, a.intent!, "intent");
        const p = await o.svc.intents.plan(o.owner, account.id, intent.id, router());
        const opts = p.options as { id: string; label: string; legs: { kind: string; usdc: string; source?: string; label?: string }[]; usdcUncovered: string; usdcNewDebt: string; fees: string; interest30d: string | null; executable: boolean }[];
        const result = {
          remainingUsdc: fromRaw(BigInt(p.remaining)), recommended: p.recommended, note: p.note, revision: p.revision, expiresAt: p.expiresAt,
          options: opts.map((x) => ({ option: x.id, label: x.label, steps: x.legs.map((l) => `${l.kind} ${l.usdc}${l.kind === "borrow" ? ` via ${l.label}` : ""}`), leavesMissingUsdc: x.usdcUncovered, newDebtUsdc: x.usdcNewDebt, feesUsdc: x.fees, interest30dUsdc: x.interest30d, executableInApp: x.executable })),
          excluded: (p.excluded as { label: string; reasons: string[] }[]).map((e) => ({ route: e.label, why: e.reasons })),
        };
        return {
          result, summary: `plan r${p.revision} ${p.recommended ?? "none"}`,
          card: { type: "FUNDING_PLAN", accountId: account.id, intentId: intent.id, title: p.recommended ? `Plan to fund ${result.remainingUsdc} USDC: your review` : `No route covers ${result.remainingUsdc} USDC now`, lines: result.options.map((x) => `${x.label}: ${x.steps.join(", ")}${x.newDebtUsdc !== "0" ? ` (new debt ${x.newDebtUsdc})` : ""}`) },
        };
      },
    },
    {
      name: "settle_intent",
      description: "Settles one FUNDED intent that a grant settles: the grant's own key signs settle_intent for exactly that intent, and the contract pays the exact amount to the fixed payee once. Only when the owner's latest message asks to settle it.",
      parameters: params({ intent: id("I", "intent ID, e.g. I1") }),
      effect: "payment",
      async run(a) {
        const { account, intent } = need(s.intents, a.intent!, "intent");
        const r = await o.svc.intents.settle(o.owner, account.id, intent.id);
        if ("xdr" in r) return { result: { status: "owner_must_sign", why: "This intent has no grant; only the owner can settle it, on the Accounts page." }, summary: "owner-only intent" };
        const facts = intentFacts(a.intent!, r, s.vendorId.get(r.recipient), r.grant ? gId(r.grant) : undefined);
        return { result: { status: r.status, reason: why(r.reason) || undefined, ...facts }, summary: `settle ${r.status}`, card: intentCard(r, account.id, r.status === "settled" ? `Settled: ${r.amount} USDC paid` : undefined) };
      },
    },
    {
      name: "get_position_risk",
      description: "Risk across the owner's XOXNO positions, Base Morpho loan, credit accounts, grants, payments and bridge transfers, from Equora's rule-based monitor: findings with severity and the owner's next step, hypothetical stress rows, and any source that could not be read. Read-only.",
      parameters: params({}),
      async run() {
        // Read-only for the agent: settling and syncing happen in the owner's check and the worker.
        const r = await (await monitor()).scan({ stellar: o.owner, base: o.base }, { by: "owner", recover: false });
        const open = r.findings.filter((f) => !f.resolvedAt);
        const failed = r.sources.filter((x) => !x.ok);
        const result = {
          checkedAt: r.checkedAt,
          findings: open.map((f) => ({ severity: f.severity, title: f.title, detail: f.detail, source: f.source.label, nextStep: f.action?.label ?? null })),
          unreadSources: failed.map((x) => `${x.label}: ${x.error}`),
          xoxnoPositions: r.positions.map((p) => ({
            account: p.id, debtUsdc: fromRaw(p.debtUsdc), health: p.healthWad === null ? "no debt" : (Number(BigInt(p.healthWad) / 10n ** 14n) / 1e4).toFixed(2),
            hypotheticalFalls: p.stress.map((x) => ({ xlmFalls: `${Number(x.dropBps) / 100}%`, health: x.healthWad === null ? null : (Number(BigInt(x.healthWad) / 10n ** 14n) / 1e4).toFixed(2), repayToStayClear: fromRaw(x.repayToSurvive) })),
          })),
        };
        const danger = open.find((f) => f.severity === "danger");
        const recovery = open.find((f) => RECOVERY.has(f.code));
        const stale = failed[0] ?? null;
        const card: Card = danger ? { type: "HIGH_RISK", title: danger.title, lines: [danger.detail] }
          : recovery ? { type: "RECOVERY_REQUIRED", title: recovery.title, lines: [recovery.detail] }
          : stale || open.some((f) => f.code === "stale") ? { type: "DATA_STALE", title: stale ? `Could not read ${stale.label}` : "Price data is stale", lines: ["Nothing from it is assumed. Borrowing from it is blocked; repaying still works."] }
          : { type: "RISK", title: open.length ? `${open.length} item${open.length > 1 ? "s" : ""} to note` : "Nothing needs attention", lines: open.slice(0, 3).map((f) => f.title) };
        return { result, summary: `monitor ${open.length} findings, ${failed.length} unread`, card };
      },
    },
  ];
}
