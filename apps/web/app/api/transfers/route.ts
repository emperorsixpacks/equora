import { bridgeEnv, chains, session, store } from "../../../lib/bridge";
import { BadRequest, handle, json, sameOrigin } from "../../../lib/server";

const view = ({ message, attestation, ...t }: Awaited<ReturnType<Awaited<ReturnType<typeof store>>["list"]>>[number]) => t;

export const GET = () => handle(async () => {
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  return json((await (await store()).list(bridgeEnv, user.base, user.stellar)).map(view));
});

/** Accepts a candidate burn hash. The worker verifies everything about it independently. */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const { direction, burnTx } = await req.json();
  const solana = direction === "sol_to_stellar" || direction === "stellar_to_sol";
  if (solana && !user.solana) return json({ error: "Link a Solana wallet first." }, 401);
  // Solana signatures are case-sensitive base58; EVM and Stellar hashes are hex.
  const raw = String(burnTx).trim();
  const hash = direction === "sol_to_stellar" ? raw : raw.toLowerCase();
  const pattern = direction === "to_stellar" ? /^0x[0-9a-f]{64}$/
    : direction === "to_base" || direction === "stellar_to_sol" ? /^[0-9a-f]{64}$/
    : direction === "sol_to_stellar" ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/ : null;
  if (!pattern?.test(hash)) throw new BadRequest("that is not a transaction hash for the source chain");
  return json(view(await (await store()).register({
    env: bridgeEnv, direction, burnTx: hash, baseAddress: user.base, stellarAddress: user.stellar,
    solanaAddress: solana ? user.solana : null,
    // The only account a transfer to Solana may pay: the linked wallet's own USDC token account.
    solanaTokenAccount: direction === "stellar_to_sol" ? (await chains.solanaUsdcAccount(user.solana!)).address : null,
  })));
});
