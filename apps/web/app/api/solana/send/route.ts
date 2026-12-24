import { createSolanaRpc, getBase64EncodedWireTransaction, getSignatureFromTransaction } from "@solana/kit";
import { cookies } from "next/headers";
import { prepared, solanaRpc } from "../../../../lib/kamino";
import { auth, BadRequest, handle, json, sameOrigin, SESSION_COOKIE } from "../../../../lib/server";

export const dynamic = "force-dynamic";
const devnet = createSolanaRpc(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com");
/**
 * Broadcast for wallets that can sign but not send. It relays only a transaction the linked wallet signed
 * whose message is exactly one this server prepared and simulated for that wallet. It adds no signature.
 */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const session = auth.session((await cookies()).get(SESSION_COOKIE)?.value);
  if (!session?.solana) return json({ error: "Link a Solana wallet first." }, 401);
  const { transaction, cluster } = await req.json().catch(() => ({}));
  if (typeof transaction !== "string" || transaction.length > 4000) throw new BadRequest("invalid transaction");
  let tx;
  try { tx = prepared.take(transaction, session.solana); } catch { throw new BadRequest("invalid transaction"); }
  if (!tx) return json({ error: "The wallet changed the transaction, or it expired. Nothing was sent." }, 409);
  const ownerSig = tx.signatures[session.solana as keyof typeof tx.signatures];
  if (!ownerSig) return json({ error: "The transaction is not signed by your linked wallet." }, 409);
  await (cluster === "devnet" ? devnet : solanaRpc).sendTransaction(getBase64EncodedWireTransaction(tx), { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3n }).send();
  return json({ signature: getSignatureFromTransaction(tx) });
});
