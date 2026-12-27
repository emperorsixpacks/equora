import { credit, creditError } from "../../../../../lib/credit";
import { fundingRouter } from "../../../../../lib/funding";
import { bridgeEnv, session, store as transfers } from "../../../../../lib/bridge";
import { BadRequest, handle, json, sameOrigin } from "../../../../../lib/server";
import { treasuryAgent } from "../../../../../lib/treasury-agent";

export const maxDuration = 60;

type Context = { params: Promise<{ id: string; action: string[] }> };
type User = NonNullable<Awaited<ReturnType<typeof session>>>;
type IntentView = Awaited<ReturnType<Awaited<ReturnType<typeof credit>>["intents"]["get"]>>;

/** One of the signed-in owner's own CCTP transfers, as the bridge worker tracks it; null if not theirs. */
const transferOf = (user: User) => async (transferId: string) => {
  if (!UUID.test(transferId)) return null;
  const t = await (await transfers()).get(transferId, bridgeEnv, user.base, user.stellar);
  return t && { id: t.id, direction: t.direction, stellarAddress: t.stellarAddress, state: t.state, burnTx: t.burnTx, mintTx: t.mintTx, amount: t.amount, fee: t.fee, error: t.error };
};

/** Adds each intent's bridge steps, with a receipt for USDC that has arrived. */
async function withBridges(user: User, id: string, list: IntentView[]) {
  const svc = await credit();
  return Promise.all(list.map(async (i) => {
    const bridges = await svc.intents.bridges(user.stellar, id, i.id, transferOf(user));
    const extra = bridges.filter((b) => b.state === "COMPLETE" && b.mintTx && !i.receipts.some((r) => r.kind === "bridge" && r.txHash === b.mintTx))
      .map((b) => ({ kind: "bridge", txHash: b.mintTx!, amount: b.arrived, by: "owner", at: new Date().toISOString() }));
    return { ...i, bridges, receipts: [...i.receipts, ...extra] as IntentView["receipts"] };
  }));
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function scope(context: Context) {
  const { id, action } = await context.params;
  if (!UUID.test(id)) throw new BadRequest("invalid account id");
  const ids = action.filter((a) => UUID.test(a));
  // The route shape with every id replaced, e.g. "grants/:id/confirm".
  return { id, path: action.map((a) => (UUID.test(a) ? ":id" : a)).join("/"), sub: ids[0] ?? "", ids };
}

/**
 *   GET overview                       account, grants, receipts, all read back from chain
 *   GET payments/:id                   one receipt, reconciled with chain
 */
export const GET = (_req: Request, context: Context) => handle(async () => {
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const { id, path, sub } = await scope(context);
  try {
    const svc = await credit();
    if (path === "overview") return json(await svc.detail(user.stellar, id));
    if (path === "payments/:id") return json(await svc.payment(user.stellar, id, sub));
    if (path === "intents") return json({ intents: await withBridges(user, id, await svc.intents.list(user.stellar, id)) });
    if (path === "intents/:id") return json((await withBridges(user, id, [await svc.intents.get(user.stellar, id, sub)]))[0]);
    if (path === "agent") return json(await (await treasuryAgent()).view(user.stellar, id));
    return json({ error: "not found" }, 404);
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});

/**
 * Owner actions return unsigned XDR for the owner's wallet; confirmations re-read the chain.
 *   deposit-drafts { amount }          withdraw-drafts { amount }      policy-drafts { paused?, floor?, windowCap? }
 *   grants/drafts { label, maxPerPayment, periodCap, lifetimeCap?, periodDays, validDays, recipients[] }
 *   grants/:id/confirm { hash }        grants/:id/revoke-drafts        grants/:id/revoke-confirm { hash }
 *   preview { grant, recipient, amount }
 *   payments { grant, recipient, amount, memo?, idempotencyKey }   signed by the grant's own key, never the owner's
 *   payments/:id/execute               approve a request waiting for the owner; payments/:id/cancel declines it
 *   payments/:id/funding-proposals     compare funding routes for a payment waiting on funds
 *   proposals/:id/deposit-drafts       exact top-up from the owner's wallet; proposals/:id/funded { hash }; proposals/:id/decline
 *
 * Liquidity intents (the chain holds the obligation, reservation and settlement):
 *   intents/drafts { recipient, amount, grant?, purpose?, ttlMinutes?, idempotencyKey }   → draft + unsigned open_intent
 *   intents/:id/open-drafts            the unsigned open_intent again, with today's revisions
 *   intents/:id/reserve-drafts { amount? }   reserve free cash      intents/:id/deposit-drafts { amount? }   deposit from the wallet
 *   intents/:id/funding-plans { useTreasury?, useWallet? }   immutable quote: cash, wallet, at most one borrow leg
 *   intents/:id/funding-plans/:id/approve { hash, option }   the owner's choice, not a signature
 *   intents/:id/settle                 delegated: signed by the grant's key, only settle_intent; owner-only: unsigned for the owner
 *   intents/:id/cancel-drafts          intents/:id/release-drafts
 *   intents/:id/receipts { hash, plan? }    confirm any step; read back from chain
 *   intents/:id/bridges { plan, transfer }  tie the owner's own CCTP transfer to the approved plan's bridge step
 *
 * Treasury agent (owner approvals are SEP-53 signatures over exact text; nothing here signs a transaction):
 *   agent/policy-drafts { cashTarget?, maxPayment?, maxNewDebt?, routes?, autoOpen?, autoReserve?, autoSettle?, intervalSecs? }
 *   agent/policy-confirm { draft, signature }       agent/start   agent/stop   agent/run-now
 *   obligations/drafts { grant, recipient, amount, label, firstDueAt, intervalDays?, maxOccurrences?, leadMinutes?, graceMinutes? }
 *   obligations/:id/confirm { signature }           obligations/:id/pause
 *   occurrences/:id/amount-drafts { amount }        occurrences/:id/amount-confirm { amount, signature }   a variable bill's exact amount
 *   occurrences/:id/skip                            nothing owed this time
 *   agent/approvals/:id/reject                      approve through intents/:id/funding-plans/:id/approve
 */
export const POST = (req: Request, context: Context) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const { id, path, sub, ids } = await scope(context);
  const body = await req.json().catch(() => ({}));
  const owner = user.stellar;
  try {
    const svc = await credit();
    switch (path) {
      case "deposit-drafts": return json(await svc.draftDeposit(owner, id, body.amount));
      case "withdraw-drafts": return json(await svc.draftWithdraw(owner, id, body.amount));
      case "policy-drafts": return json(await svc.draftPolicy(owner, id, body));
      case "grants/drafts": return json(await svc.draftGrant(owner, id, body));
      case "grants/:id/confirm": return json(await svc.confirmGrant(owner, id, sub, String(body.hash ?? "")));
      case "grants/:id/revoke-drafts": return json(await svc.draftRevoke(owner, id, sub));
      case "grants/:id/revoke-confirm": return json(await svc.confirmRevoke(owner, id, sub, String(body.hash ?? "")));
      case "preview": return json(await svc.preview(owner, id, String(body.grant ?? ""), body.recipient, body.amount));
      case "payments": return json(await svc.requestPayment(owner, id, { ...body, by: "owner" }));
      // The owner approves or declines a request an agent drafted in chat.
      case "payments/:id/execute": return json(await svc.execute(owner, id, sub));
      case "payments/:id/cancel": return json(await svc.cancel(owner, id, sub));
      // Shortfall funding: compare routes, then the owner funds it themselves. Nothing here borrows.
      case "payments/:id/funding-proposals": return json(await svc.fundingProposal(owner, id, sub,
        fundingRouter({ owner, base: user.base, solana: user.solana, walletUsdc: () => svc.chain.usdcBalance(owner) })));
      case "proposals/:id/deposit-drafts": return json(await svc.proposalDeposit(owner, id, sub));
      case "proposals/:id/funded": return json(await svc.proposalFunded(owner, id, sub, String(body.hash ?? "")));
      case "proposals/:id/decline": return json(await svc.declineProposal(owner, id, sub));
      case "intents/drafts": return json(await svc.intents.draft(owner, id, { ...body, by: "owner" }));
      case "intents/:id/open-drafts": return json({ xdr: await svc.intents.openTx(owner, id, sub) });
      case "intents/:id/reserve-drafts": return json(await svc.intents.reserveTx(owner, id, sub, body.amount));
      case "intents/:id/deposit-drafts": return json(await svc.intents.depositTx(owner, id, sub, body.amount));
      case "intents/:id/funding-plans": return json(await svc.intents.plan(owner, id, sub,
        fundingRouter({ owner, base: user.base, solana: user.solana, walletUsdc: () => svc.chain.usdcBalance(owner) }), body));
      case "intents/:id/funding-plans/:id/approve": {
        const p = await svc.intents.approve(owner, id, sub, ids[1] ?? "", body.hash, body.option);
        await svc.store.markApprovalForPlan(p.id, "approved");
        return json(p);
      }
      case "intents/:id/settle": return json(await svc.intents.settle(owner, id, sub));
      case "intents/:id/cancel-drafts": return json(await svc.intents.cancelTx(owner, id, sub));
      case "intents/:id/release-drafts": return json(await svc.intents.releaseTx(owner, id, sub));
      case "intents/:id/receipts": {
        const v = await svc.intents.confirm(owner, id, sub, String(body.hash ?? ""), body.plan);
        // A confirmed funding step wakes the agent now rather than at its next scheduled run.
        await svc.store.wakeAgent(id, "funding-confirmed");
        return json(v);
      }
      case "intents/:id/bridges": return json(await svc.intents.linkBridge(owner, id, sub, body.plan, await transferOf(user)(String(body.transfer ?? ""))));
      case "agent/policy-drafts": return json(await (await treasuryAgent(new URL(req.url).origin)).policyDraft(owner, id, body));
      case "agent/policy-confirm": return json(await (await treasuryAgent()).policyConfirm(owner, id, body.draft, body.signature));
      case "agent/start": return json(await (await treasuryAgent()).start(owner, id));
      case "agent/stop": return json(await (await treasuryAgent()).stop(owner, id));
      case "agent/run-now": return json(await (await treasuryAgent()).runNow(owner, id));
      case "agent/approvals/:id/reject": return json(await (await treasuryAgent()).rejectApproval(owner, id, sub));
      case "obligations/drafts": return json(await (await treasuryAgent(new URL(req.url).origin)).obligationDraft(owner, id, body));
      case "obligations/:id/confirm": return json(await (await treasuryAgent()).obligationConfirm(owner, id, sub, body.signature));
      case "obligations/:id/pause": return json(await (await treasuryAgent()).obligationPause(owner, id, sub));
      case "occurrences/:id/amount-drafts": return json(await (await treasuryAgent(new URL(req.url).origin)).amountDraft(owner, id, sub, body.amount));
      case "occurrences/:id/amount-confirm": return json(await (await treasuryAgent(new URL(req.url).origin)).amountConfirm(owner, id, sub, body.amount, body.signature));
      case "occurrences/:id/skip": return json(await (await treasuryAgent()).skipOccurrence(owner, id, sub));
      default: return json({ error: "not found" }, 404);
    }
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});
