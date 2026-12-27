import "server-only";
import type { Address } from "viem";
import { fromRaw } from "../../../packages/credit/src/index";
import type { CreditService } from "../../../packages/credit/src/service";
import type { Card, Params, Tool } from "./agent";
import { fundingRouter } from "./funding";
import { monitor } from "./monitor";
import { treasuryAgent } from "./treasury-agent";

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

  // ----- The treasury agent: read its mandate, bills, alerts and approvals; queue a run. -----
  type AgentView = Awaited<ReturnType<Awaited<ReturnType<typeof treasuryAgent>>["view"]>>;
  let engine: ReturnType<typeof treasuryAgent> | null = null;
  const agent = () => (engine ??= treasuryAgent());
  const views = new Map<string, Promise<AgentView>>();
  const viewOf = (d: Detail) => {
    if (!views.has(d.id)) views.set(d.id, agent().then((x) => x.view(o.owner, d.id)));
    return views.get(d.id)!;
  };
  const agentAccount = (key: string) => {
    const d = need(s.accounts, key, "account");
    if (!d.chain.actionFlags) throw Object.assign(new Error(`${key} was made before per-action grants and cannot host the treasury agent`), { code: "ACCOUNT_TOO_OLD" });
    return d;
  };
  /** The accounts the agent can run on: one if named, otherwise every eligible one in scope. */
  const agentAccounts = (key?: string) => (key ? [agentAccount(key)] : [...s.accounts.values()].filter((d) => d.chain.actionFlags));
  const iId = (row: string | null) => (row ? s.idOf(s.intents, (x) => x.intent.id === row) ?? "not in the ten newest" : null);
  const utc = (v: string | number) => new Date(typeof v === "number" ? v * 1000 : v).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const accountArg = { account: id("A", "account ID, e.g. A1") };
  const optionalAccount = params({ account: id("A", "account ID; omit for every account the agent can run on") }, []);

  const agentTools: Tool[] = [
    {
      name: "get_mandate",
      description: "The treasury agent's signed operating policy for one account, whether it is on, paused on chain or degraded (and why), its next run, and what each grant's key may do on chain (pay, open, reserve, settle). Read-only.",
      parameters: params(accountArg),
      async run(a) {
        const d = agentAccount(a.account!);
        const v = await viewOf(d);
        const result = {
          account: a.account, agent: v.state.enabled ? (v.state.degraded.length ? "on, degraded" : "on") : "off", degradedBecause: v.state.degraded, pausedOnChain: v.state.paused,
          lastRun: v.state.lastRunAt && { at: utc(v.state.lastRunAt), outcome: v.state.lastOutcome }, nextRun: v.state.enabled && v.state.nextRunAt ? utc(v.state.nextRunAt) : null,
          policy: v.policy ? {
            revision: v.policy.revision, signedAt: v.policy.approvedAt && utc(v.policy.approvedAt), largestPaymentUsdc: v.policy.maxPayment, freeCashTargetUsdc: v.policy.cashTarget,
            newDebtItMayProposeUsdc: v.policy.maxNewDebt, routes: v.policy.routes, opens: v.policy.autoOpen, reserves: v.policy.autoReserve, settles: v.policy.autoSettle, runsEverySeconds: v.policy.intervalSecs,
          } : "none signed yet",
          authority: v.authority.map((g) => ({ grant: gId(g.grant) ?? g.label, agent: g.label, status: g.status, mayDo: g.legacy ? ["pay", "settle"] : g.actions, validUntil: g.validUntil && day(g.validUntil), leftThisWindowUsdc: g.windowLeft })),
          never: "It never borrows, sells, repays or withdraws, and every loan needs the owner's own signature.",
        };
        return {
          result, summary: `mandate ${result.agent}`,
          card: { type: "AGENT_STATUS", accountId: d.id, title: `Treasury agent: ${result.agent}${v.state.paused ? ", account paused on chain" : ""}`, lines: v.policy ? [`Largest payment ${v.policy.maxPayment} USDC; may propose up to ${v.policy.maxNewDebt} USDC of new debt.`, ...(result.nextRun ? [`Next run ${result.nextRun}.`] : [])] : ["No policy signed yet: sign one in the Treasury agent section."] },
        };
      },
    },
    {
      name: "list_due_obligations",
      description: "The owner-signed bills the treasury agent pays, with each payment's due time, status (scheduled, open, paid, blocked, skipped) and its intent ID once opened. A variable bill has a cap; each payment needs the owner's signed amount (amountNeeded) before the agent pays it, which the owner signs in the Bills section. Read-only.",
      parameters: optionalAccount,
      async run(a) {
        const out = [];
        for (const d of agentAccounts(a.account)) {
          const v = await viewOf(d);
          for (const b of v.obligations.filter((x) => x.status !== "draft")) out.push({
            account: aId(d), bill: b.label, ...(b.variable ? { variable: true, capUsdc: b.amount } : { amountUsdc: b.amount }), payee: s.vendorId.get(b.recipient) ?? "unlisted", repeats: b.intervalDays ? `every ${b.intervalDays} days, ${b.maxOccurrences} times` : "once", status: b.status,
            payments: b.occurrences.map((x) => ({ due: utc(x.dueAt), status: x.status === "settled" ? "paid" : x.status, why: x.reason, intent: iId(x.intent),
              ...(b.variable ? { amountUsdc: x.amount, amountNeeded: !x.amount && !x.intent && ["scheduled", "blocked"].includes(x.status) } : {}) })),
          });
        }
        return { result: out.length ? out : { note: "No bills yet. The owner adds and signs them in the Treasury agent section of the Accounts page." }, summary: `${out.length} bills` };
      },
    },
    {
      name: "get_treasury_snapshot",
      description: "One account's cash as the agent sees it: balance, reserved, protected floor and free cash read from Stellar now, and from the agent's latest report the payments still to cover, the shortfall and any top-up to the cash target (plans, not cash). Read-only.",
      parameters: params(accountArg),
      async run(a) {
        const d = agentAccount(a.account!);
        const v = await viewOf(d);
        const r = v.reports[0]?.report as { obligations?: { upcoming: number; remainingDue: string; shortfall: string; cashTargetTopUp: string }; settled?: { amount: string }[] } | undefined;
        return {
          result: {
            account: a.account, actualNow: { balanceUsdc: d.chain.balance, reservedUsdc: d.chain.reserved, floorUsdc: d.chain.floor, freeUsdc: d.chain.free, pausedOnChain: d.chain.paused },
            plannedFromLatestReport: r?.obligations ? { day: v.reports[0]!.day, upcomingPayments: r.obligations.upcoming, stillToCoverUsdc: r.obligations.remainingDue, shortfallUsdc: r.obligations.shortfall, topUpToCashTargetUsdc: r.obligations.cashTargetTopUp, paidThatDay: (r.settled ?? []).map((x) => x.amount) } : "no report yet",
          },
          summary: "snapshot",
        };
      },
    },
    {
      name: "list_agent_alerts",
      description: "Open treasury-agent alerts (shortfalls, blocked payments, a grant ending before a bill is due, failed runs), deduplicated, with when each was first and last seen. Read-only.",
      parameters: optionalAccount,
      async run(a) {
        const out = [];
        for (const d of agentAccounts(a.account)) for (const x of (await viewOf(d)).alerts.filter((y) => !y.resolvedAt))
          out.push({ account: aId(d), severity: x.severity, title: x.title, detail: x.detail, since: utc(x.firstAt), lastChecked: utc(x.lastAt), timesRaised: x.seen });
        const worst = out.find((x) => x.severity === "danger") ?? out[0];
        return { result: out.length ? out : { note: "No open alerts." }, summary: `${out.length} alerts`, card: worst && { type: worst.severity === "danger" ? "HIGH_RISK" : "RISK", title: worst.title, lines: [worst.detail] } };
      },
    },
    {
      name: "list_agent_approvals",
      description: "Funding approvals the treasury agent raised because a bill is short of cash: the missing amount, the deadline, each option with any new debt, and the intent ID. The owner approves and signs every step on the Accounts page; this tool cannot approve. Read-only.",
      parameters: optionalAccount,
      async run(a) {
        const out = [];
        let first: { d: Detail; ap: AgentView["approvals"][number] } | null = null;
        for (const d of agentAccounts(a.account)) for (const ap of (await viewOf(d)).approvals.filter((x) => x.status === "open")) {
          first ??= { d, ap };
          out.push({ account: aId(d), bill: ap.obligation, missingUsdc: ap.missing, dueBy: utc(ap.deadline), intent: iId(ap.intent), recommended: ap.recommended, options: ap.options.map((x: { id: string; legs: string[]; newDebt: string; leavesMissing: string }) => ({ option: x.id, steps: x.legs, newDebtUsdc: x.newDebt, leavesMissingUsdc: x.leavesMissing })) });
        }
        return {
          result: out.length ? out : { note: "No approvals waiting." }, summary: `${out.length} approvals`,
          card: first ? { type: "AGENT_APPROVAL", accountId: first.d.id, intentId: first.ap.intent, title: `${first.ap.missing} USDC short for ${first.ap.obligation}: your review`, lines: [`Due by ${utc(first.ap.deadline)}.`, ...first.ap.options.map((x: { id: string; legs: string[]; newDebt: string }) => `${x.id}: ${x.legs.join(", ")}${Number(x.newDebt) > 0 ? ` (new debt ${x.newDebt})` : ""}`)] } : undefined,
        };
      },
    },
    {
      name: "get_agent_activity",
      description: "What the treasury agent did recently on one account: each step (open, reserve, funding, settle, blocked) with its result and transaction. Read-only.",
      parameters: params(accountArg),
      async run(a) {
        const d = agentAccount(a.account!);
        const steps = (await viewOf(d)).runs.flatMap((r) => (r.steps ?? []).map((x) => ({ at: utc(x.at), action: x.action, ok: x.ok, detail: x.detail, tx: x.tx ? short(x.tx) : null }))).slice(0, 12);
        return { result: steps.length ? steps : { note: "No actions yet." }, summary: `${steps.length} steps` };
      },
    },
    {
      name: "queue_agent_run",
      description: "Asks the treasury agent to run on its next clock tick for one account. The agent then acts only within the owner-signed policy and the grant's on-chain flags: open due bills, reserve free cash, raise approvals, settle funded intents. It never borrows. Only when the owner's latest message asks for it.",
      parameters: params(accountArg),
      effect: "payment",
      async run(a) {
        const d = agentAccount(a.account!);
        const r = await (await agent()).wake(o.owner, d.id, "assistant");
        return { result: { status: "queued", runsAround: r.nextRunAt && utc(r.nextRunAt), note: "Queued, not done: check get_agent_activity after the run." }, summary: "agent run queued", card: { type: "AGENT_STATUS", accountId: d.id, title: "Agent run queued", lines: ["It runs on the next clock tick, within its signed policy."] } };
      },
    },
  ];

  return [
    ...agentTools,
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
      description: "For an OPEN intent: a deterministic plan to fund what is missing. Free treasury cash first, then the owner's Stellar wallet, then the owner's own USDC on Base or Solana bridged with CCTP (no debt), or at most one secured loan (XOXNO on Stellar, Morpho on Base or Kamino on Solana via CCTP), with fees, rates, risks and excluded routes. Quotes only: nothing is reserved, moved or borrowed.",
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
