import { bridgeEnv, chains, session, store } from "../../../../../lib/bridge";
import { prepared } from "../../../../../lib/kamino";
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
  if (transfer.direction === "stellar_to_sol") {
    if (!user.solana || user.solana !== transfer.solanaAddress) throw new BadRequest("link the Solana wallet this transfer pays");
    const tx = await chains.solanaMintTx(user.solana, attested).catch(refuse);
    prepared.remember(tx.transaction, user.solana);
    return json({ solana: tx });
  }
  return transfer.direction === "to_stellar" || transfer.direction === "sol_to_stellar"
    ? json({ xdr: await chains.stellarMintTx(user.stellar, attested).catch(refuse) })
    : json({ call: chains.baseMintCall(user.base, attested, Math.floor(Date.now() / 1000) + 300) });
});

export const POST = (req: Request, context: Context) => handle(async () => {
  sameOrigin(req);
  const { transfer } = await owned(context);
  const raw = String((await req.json()).mintTx).trim();
  const hash = transfer.direction === "stellar_to_sol" ? raw : raw.toLowerCase();
  const ok = transfer.direction === "stellar_to_sol" ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(hash) : /^(0x)?[0-9a-f]{64}$/.test(hash);
  if (!ok) throw new BadRequest("invalid transaction hash");
  return json({ ok: await (await store()).mintSubmitted(transfer.id, hash) });
});
