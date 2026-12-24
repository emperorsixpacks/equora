import { chains, session } from "../../../../lib/bridge";
import { prepared } from "../../../../lib/kamino";
import { BadRequest, handle, json, sameOrigin } from "../../../../lib/server";

export const dynamic = "force-dynamic";
/** The linked wallet's USDC token account on Solana: where a transfer to Solana must land. */
export const GET = () => handle(async () => {
  const user = await session();
  if (!user?.solana) return json({ error: "Link a Solana wallet first." }, 401);
  return json(await chains.solanaUsdcAccount(user.solana));
});

/** An unsigned transaction that creates that account. It moves no funds; the owner pays its rent. */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user?.solana) return json({ error: "Link a Solana wallet first." }, 401);
  if ((await chains.solanaUsdcAccount(user.solana)).exists) throw new BadRequest("the USDC account already exists");
  const tx = await chains.solanaCreateUsdcAccountTx(user.solana).catch((e: Error) => { throw new BadRequest(e.message.split("\n")[0]); });
  prepared.remember(tx.transaction, user.solana);
  return json(tx);
});
