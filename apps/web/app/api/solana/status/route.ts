import { createSolanaRpc, type Signature } from "@solana/kit";
import { solanaRpc } from "../../../../lib/kamino";

const devnet = createSolanaRpc(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com");
import { BadRequest, handle, json } from "../../../../lib/server";

export const dynamic = "force-dynamic";
/** Confirmation state of a mainnet signature: read only, no session needed. */
export const GET = (req: Request) => handle(async () => {
  const sig = new URL(req.url).searchParams.get("sig") ?? "";
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(sig)) throw new BadRequest("invalid signature");
  const rpc = new URL(req.url).searchParams.get("cluster") === "devnet" ? devnet : solanaRpc;
  const { value } = await rpc.getSignatureStatuses([sig as Signature], { searchTransactionHistory: false }).send();
  const s = value[0];
  if (!s) return json({ status: "pending" });
  if (s.err) return json({ status: "failed", error: JSON.stringify(s.err, (_, v) => (typeof v === "bigint" ? v.toString() : v)) });
  return json({ status: s.confirmationStatus === "processed" ? "pending" : s.confirmationStatus, slot: s.slot });
});
