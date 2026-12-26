import { credit, creditError, creditNet } from "../../../lib/credit";
import { session } from "../../../lib/bridge";
import { BadRequest, handle, json, sameOrigin } from "../../../lib/server";

/** The signed-in Stellar wallet's credit accounts, read back from chain. */
export const GET = () => handle(async () => {
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  try {
    const svc = await credit();
    return json({ network: creditNet, delegatePayments: svc.flags.delegatePayments, accounts: await svc.list(user.stellar) });
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});

/**
 * Owner actions that exist before any account does. Each returns an unsigned transaction for the
 * owner's wallet, or confirms one by reading the chain.
 *   { action: "draft", windowCap?, floor?, periodDays? }
 *   { action: "confirm", hash, name }
 *   { action: "test-usdc", amount }   testnet only
 */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const body = await req.json().catch(() => { throw new BadRequest("expected JSON"); });
  try {
    const svc = await credit();
    if (body.action === "draft") return json(await svc.draftAccount(user.stellar, body));
    if (body.action === "confirm") return json(await svc.confirmAccount(user.stellar, String(body.hash ?? ""), body.name));
    if (body.action === "test-usdc") return json(await svc.draftTestUsdc(user.stellar, body.amount));
    throw new BadRequest("unknown action");
  } catch (e) { return creditError(e) ?? Promise.reject(e); }
});
