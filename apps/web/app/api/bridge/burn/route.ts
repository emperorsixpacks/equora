import { isAddress as isSolanaAddress } from "@solana/kit";
import { solanaWriteGate, writeGate } from "../../../../lib/auth";
import { prepared } from "../../../../lib/kamino";
import { bridgeEnv, chains, session } from "../../../../lib/bridge";
import { BadRequest, handle, json, policy, sameOrigin, units } from "../../../../lib/server";

/** Builds an unsigned burn to the signed-in user's own other wallet. No other recipient is accepted. */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const { direction, amount, step, eventAccount } = await req.json();
  const value = units(amount, 6);
  if (value <= 0n) throw new BadRequest("amount must be positive");
  const solana = direction === "sol_to_stellar" || direction === "stellar_to_sol";
  if (solana && !user.solana) return json({ error: "Link a Solana wallet first." }, 401);
  if (bridgeEnv === "mainnet") {
    const blocked = solana ? solanaWriteGate(user.solana, process.env) : writeGate(user.base, process.env);
    if (blocked) return json({ error: blocked }, 403);
    if (value > policy.loanCap) throw new BadRequest("amount exceeds the pilot limit");
  }
  const refuse = (e: Error) => { throw new BadRequest(e.message.split("\n")[0]); };
  if (direction === "to_stellar")
    return json({ calls: await chains.baseBurnCalls(user.base, value, user.stellar, Math.floor(Date.now() / 1000) + 300).catch(refuse) });
  if (direction === "sol_to_stellar") {
    // The browser generated this key and will co-sign; it only names the event account, it holds no funds.
    if (typeof eventAccount !== "string" || !isSolanaAddress(eventAccount) || eventAccount === user.solana) throw new BadRequest("invalid event account");
    const tx = await chains.solanaBurnTx(user.solana!, eventAccount, value, user.stellar).catch(refuse);
    prepared.remember(tx.transaction, user.solana!);
    return json(tx);
  }
  if (direction === "stellar_to_sol" && (step === "approve" || step === "burn"))
    return json({ xdr: await chains.stellarBurnToSolanaTx(step, user.stellar, value, user.solana!).catch(refuse) });
  if (direction === "to_base" && (step === "approve" || step === "burn"))
    return json({ xdr: await chains.stellarBurnTx(step, user.stellar, value, user.base).catch(refuse) });
  throw new BadRequest("unknown direction");
});
