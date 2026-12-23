import { writeGate } from "../../../../lib/auth";
import { bridgeEnv, chains, session } from "../../../../lib/bridge";
import { BadRequest, handle, json, policy, sameOrigin, units } from "../../../../lib/server";

/** Builds an unsigned burn to the signed-in user's own other wallet. No other recipient is accepted. */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const { direction, amount, step } = await req.json();
  const value = units(amount, 6);
  if (value <= 0n) throw new BadRequest("amount must be positive");
  if (bridgeEnv === "mainnet") {
    const blocked = writeGate(user.base, process.env);
    if (blocked) return json({ error: blocked }, 403);
    if (value > policy.loanCap) throw new BadRequest("amount exceeds the pilot limit");
  }
  const refuse = (e: Error) => { throw new BadRequest(e.message.split("\n")[0]); };
  if (direction === "to_stellar")
    return json({ calls: await chains.baseBurnCalls(user.base, value, user.stellar, Math.floor(Date.now() / 1000) + 300).catch(refuse) });
  if (direction === "to_base" && (step === "approve" || step === "burn"))
    return json({ xdr: await chains.stellarBurnTx(step, user.stellar, value, user.base).catch(refuse) });
  throw new BadRequest("unknown direction");
});
