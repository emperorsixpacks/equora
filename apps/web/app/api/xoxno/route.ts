import { TransactionBuilder } from "@stellar/stellar-sdk";
import { toRaw } from "../../../../../packages/credit/src/index";
import { SPOKE, XoxnoError } from "../../../../../packages/lending/src/xoxno";
import { session } from "../../../lib/bridge";
import { creditEnv, creditError } from "../../../lib/credit";
import { BadRequest, handle, json, morphoDebt, sameOrigin } from "../../../lib/server";
import { debtGate, xoxno, xoxnoError } from "../../../lib/xoxno";

const fail = (e: unknown) => xoxnoError(e) ?? creditError(e) ?? Promise.reject(e);
const amount = (v: unknown) => toRaw(String(v ?? ""));
/** Pilot debt elsewhere, in 7-decimal USDC: only counted where the cap applies (mainnet). */
const otherDebt = async (base: `0x${string}`) => (creditEnv === "mainnet" ? (await morphoDebt(base)) * 10n : 0n);

/** The market as XOXNO's controller reports it now, and the signed-in wallet's XOXNO accounts. */
export const GET = () => handle(async () => {
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  try {
    const x = xoxno();
    const [market, accounts] = await Promise.all([x.market(), x.accounts(user.stellar)]);
    return json({ network: creditEnv, spoke: SPOKE, market, accounts, debtGate: debtGate(user.stellar) });
  } catch (e) { return fail(e); }
});

/**
 * Unsigned XOXNO transactions for the owner's wallet. Supply and borrow open debt and pass the
 * mainnet gate and a fresh quote; repay and withdraw are never gated.
 *   { action: "quote", borrow, supply?, account? }
 *   { action: "supply", amount, account? }     XLM
 *   { action: "borrow", account, amount }      USDC, to the owner's wallet
 *   { action: "repay", account, amount | "full" }
 *   { action: "withdraw", account, amount | "all" }
 *   { action: "confirm", hash }                waits for the owner's transaction, then rereads
 */
export const POST = (req: Request) => handle(async () => {
  sameOrigin(req);
  const user = await session();
  if (!user) return json({ error: "Verify your wallets first." }, 401);
  const body = await req.json().catch(() => { throw new BadRequest("expected JSON"); });
  const owner = user.stellar;
  const account = body.account ? String(body.account) : null;
  if (account !== null && !/^\d{1,19}$/.test(account)) throw new BadRequest("account must be a XOXNO account number");
  try {
    const x = xoxno();
    const gate = () => { const g = debtGate(owner); if (g) throw new XoxnoError("WRITES_DISABLED", g); };
    switch (body.action) {
      case "quote":
        return json(await x.quote(owner, { borrowUsdc: body.borrow ? amount(body.borrow) : 0n, supplyXlm: body.supply ? amount(body.supply) : 0n, accountId: account, otherDebt: await otherDebt(user.base) }));
      case "supply":
        gate();
        return json({ xdr: await x.supplyTx(owner, amount(body.amount), account) });
      case "borrow":
        gate();
        if (!account) throw new BadRequest("account is required");
        return json(await x.borrowTx(owner, account, amount(body.amount), await otherDebt(user.base)));
      case "repay":
        if (!account) throw new BadRequest("account is required");
        return json({ xdr: await x.repayTx(owner, account, body.amount === "full" ? "full" : amount(body.amount)) });
      case "withdraw":
        if (!account) throw new BadRequest("account is required");
        return json({ xdr: await x.withdrawTx(owner, account, body.amount === "all" ? "all" : amount(body.amount)) });
      case "confirm": {
        const hash = String(body.hash ?? "");
        if (!/^[0-9a-f]{64}$/.test(hash)) throw new BadRequest("hash must be a transaction hash");
        const r = await x.server.pollTransaction(hash, { attempts: 40 });
        if (r.status !== "SUCCESS") return json({ error: `Transaction ${r.status.toLowerCase()}.`, code: "TX_FAILED" }, 422);
        const tx = TransactionBuilder.fromXDR(r.envelopeXdr.toXDR("base64"), x.deployment.passphrase);
        if ("source" in tx && tx.source !== owner) return json({ error: "That transaction was not sent by this wallet.", code: "NOT_OWNER" }, 422);
        return json({ hash, ledger: r.ledger, accounts: await x.accounts(owner) });
      }
      default:
        throw new BadRequest("unknown action");
    }
  } catch (e) { return fail(e); }
});
