import { bridgeEnv, chains, session, store } from "../../../../../lib/bridge";
import { BadRequest, handle, json, sameOrigin } from "../../../../../lib/server";

type Context = { params: Promise<{ id: string }> };

async function owned(context: Context) {
  const user = await session();
  const { id } = await context.params;
  if (!user) throw new BadRequest("Verify your wallets first.");
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new BadRequest("unknown transfer");
  const transfer = await (await store()).get(id, bridgeEnv, user.base, user.stellar);
  if (!transfer) throw new BadRequest("unknown transfer");
  return { user, transfer };
}

/** The unsigned mint for an attested transfer. Not behind the mainnet switch: it only completes a burn. */
export const GET = (_req: Request, context: Context) => handle(async () => {
  const { user, transfer } = await owned(context);
  if (transfer.state !== "ATTESTED") throw new BadRequest("this transfer is not waiting to be received");
  const attested = { message: transfer.message!, attestation: transfer.attestation! };
  const refuse = (e: Error) => { throw new BadRequest(e.message.split("\n")[0]); };
  return transfer.direction === "to_stellar"
    ? json({ xdr: await chains.stellarMintTx(user.stellar, attested).catch(refuse) })
    : json({ call: chains.baseMintCall(user.base, attested, Math.floor(Date.now() / 1000) + 300) });
});

export const POST = (req: Request, context: Context) => handle(async () => {
  sameOrigin(req);
  const { transfer } = await owned(context);
  const hash = String((await req.json()).mintTx).trim().toLowerCase();
  if (!/^(0x)?[0-9a-f]{64}$/.test(hash)) throw new BadRequest("invalid transaction hash");
  return json({ ok: await (await store()).mintSubmitted(transfer.id, hash) });
});
