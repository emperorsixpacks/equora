import { credit, creditError } from "../../../../../lib/credit";
import { fundingRouter } from "../../../../../lib/funding";
import { session } from "../../../../../lib/bridge";
import { BadRequest, handle, json, sameOrigin } from "../../../../../lib/server";

type Context = { params: Promise<{ id: string; action: string[] }> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function scope(context: Context) {
  const { id, action } = await context.params;
  if (!UUID.test(id)) throw new BadRequest("invalid account id");
  const ids = action.filter((a) => UUID.test(a));
  // The route shape with every id replaced, e.g. "grants/:id/confirm".
  return { id, path: action.map((a) => (UUID.test(a) ? ":id" : a)).join("/"), sub: ids[0] ?? "" };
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
 */
export const POST = (req: Request, context: Context) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const { id, path, sub } = await scope(context);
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
      default: return json({ error: "not found" }, 404);
    }
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});
