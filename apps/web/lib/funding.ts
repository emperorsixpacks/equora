import "server-only";
import { formatUnits, type Address } from "viem";
import { cctp } from "../../../packages/config/src/index";
import { fromRaw } from "../../../packages/credit/src/index";
import { fromCctp, grossForNet, interest30d, toCctp, type FundingRoute } from "../../../packages/credit/src/funding";
import type { Router } from "../../../packages/credit/src/service";
import { bridgeEnv, chains } from "./bridge";
import { creditEnv } from "./credit";
import { adapter } from "./server";
import { debtGate, xoxno } from "./xoxno";
import { SPOKE, fmt7, fmtWad } from "../../../packages/lending/src/xoxno";
const usd6 = (raw: bigint) => formatUnits(raw, 6);
const NO_BASE = "0x0000000000000000000000000000000000000000";
const now = () => new Date().toISOString();

/** An account on testnet cannot receive mainnet loan proceeds. Said plainly on every mainnet route. */
const networkGap = () => (creditEnv === "testnet" ? ["Your credit account is on Stellar testnet; this loan is on mainnet, so its USDC cannot reach it."] : []);

function failed(id: string, label: string, settlement: FundingRoute["settlement"], network: string, source: string, e: unknown): FundingRoute {
  return {
    id, label, settlement, network, netToAccount: 0n, gross: null, fees: "0", borrowApy: null, interest30d: null, steps: [], risks: [],
    blockers: [`Could not read this route right now (${(e as Error).message.split("\n")[0]!.slice(0, 120)}).`], inApp: false, source, observedAt: now(),
  };
}

/** Read every route for one net shortfall (raw 7-decimal USDC). Reads only; each route fails on its own. */
export function fundingRouter(o: { owner: string; base: Address; solana?: string; walletUsdc: () => Promise<bigint> }): Router {
  return async (net) => {
    const cctpNet = toCctp(net);
    const routes = await Promise.all([
      // 1. The owner's own USDC on Stellar: a plain deposit, no debt.
      (async (): Promise<FundingRoute> => {
        const have = await o.walletUsdc();
        return {
          id: "wallet", label: "Deposit from your Stellar wallet", settlement: "WALLET", network: `Stellar ${creditEnv}`,
          netToAccount: net, gross: fromRaw(net), fees: "0", borrowApy: null, interest30d: null,
          steps: [`Sign a deposit of ${fromRaw(net)} USDC into the credit account`, "Equora checks the payment again, then you approve it"],
          risks: ["None beyond the payment itself: this is your own USDC, not a loan."],
          blockers: have >= net ? [] : [`Your wallet holds ${fromRaw(have)} USDC; ${fromRaw(net)} is needed.`],
          inApp: true, source: "Stellar RPC, USDC balance", observedAt: now(),
        };
      })().catch((e) => failed("wallet", "Deposit from your Stellar wallet", "WALLET", `Stellar ${creditEnv}`, "Stellar RPC", e)),

      // 1b. The owner's own USDC on Base or Solana, bridged with Circle CCTP: cash, no debt.
      ...(["base", "solana"] as const).map((chain) => (async (): Promise<FundingRoute> => {
        const id = `${chain}-wallet`, name = chain === "base" ? "Base" : "Solana";
        const net6 = cctp[bridgeEnv];
        const from = chain === "base" ? net6.base.domain : net6.solana.domain;
        const { gross, fee } = await grossForNet(cctpNet.raw6, (g) => chains.maxFee(from, net6.stellar.domain, g));
        const linked = chain === "base" ? o.base !== NO_BASE : !!o.solana;
        const have = !linked ? 0n : chain === "base" ? await chains.baseUsdcBalance(o.base) : (await chains.solanaUsdcAccount(o.solana!)).balance;
        const network = `${name} ${bridgeEnv === "mainnet" ? "mainnet" : chain === "base" ? "Sepolia" : "devnet"} → Stellar`;
        return {
          id, label: `Bridge your own USDC from ${name} (Circle CCTP)`, settlement: "CCTP", network, debtFree: true,
          netToAccount: fromCctp(gross - fee), gross: usd6(gross), fees: usd6(fee), borrowApy: null, interest30d: null,
          steps: [`Send ${usd6(gross)} USDC from your ${name} wallet to your Stellar wallet on the Transfers page (Circle CCTP, about 15-20 minutes)`, "Deposit it into the intent from your Stellar wallet"],
          risks: ["Your own USDC, not a loan.", "The bridge is asynchronous: the intent is funded only when the deposit lands.",
            ...(cctpNet.excess7 > 0n ? [`Rounded up by ${fromRaw(cctpNet.excess7)} USDC to CCTP's 6 decimals.`] : [])],
          blockers: [
            ...(bridgeEnv !== creditEnv ? [`Transfers run on ${bridgeEnv}; your credit account is on ${creditEnv}.`] : []),
            ...(!linked ? [`Link a ${name} wallet first.`] : have < gross ? [`Your ${name} wallet holds ${usd6(have)} USDC; ${usd6(gross)} is needed.`] : []),
          ],
          inApp: true, source: `${name} RPC, USDC balance; Circle fee API`, observedAt: now(),
        };
      })().catch((e) => failed(`${chain}-wallet`, `Bridge your own USDC from ${chain === "base" ? "Base" : "Solana"} (Circle CCTP)`, "CCTP", `${chain} → Stellar`, `${chain} RPC`, e))),

      // 2. Native Stellar borrowing on XOXNO, same network as the account: no bridge. Quoted from chain state.
      (async (): Promise<FundingRoute> => {
        const x = xoxno();
        const mine = (await x.accounts(o.owner)).filter((a) => a.spoke === SPOKE);
        const acct = mine.find((a) => a.debtUsdc > 0n) ?? mine[0] ?? null;
        const first = await x.quote(o.owner, { borrowUsdc: net, accountId: acct?.id });
        const q = first.xlmNeeded > 0n ? await x.quote(o.owner, { borrowUsdc: net, accountId: acct?.id, supplyXlm: first.xlmNeeded }) : first;
        const apy = q.market.indexer.borrowApy;
        const gate = debtGate(o.owner);
        return {
          id: "xoxno", label: "Borrow natively on Stellar (XOXNO)", settlement: "NATIVE_STELLAR", network: `Stellar ${creditEnv}`,
          netToAccount: net, gross: fromRaw(net), fees: "0", borrowApy: apy, interest30d: apy === null ? null : interest30d(Number(fromRaw(net)), apy).toFixed(7),
          steps: [
            ...(q.supplyXlm > 0n ? [`Supply ${fmt7(q.supplyXlm)} XLM to XOXNO Blue Chip${acct ? ` (account ${acct.id})` : " (opens a new account)"}`] : []),
            `Borrow ${fromRaw(net)} USDC to your own Stellar wallet`, "Deposit it into the credit account, then approve the payment", "Repay XOXNO on Stellar whenever you like",
          ],
          risks: [
            "Variable rate.",
            `XOXNO can liquidate your XLM if its price falls${q.projected.liquidationPriceWad ? ` to about $${fmtWad(q.projected.liquidationPriceWad)}` : ""}; Equora cannot stop that.`,
            ...(q.projected.healthWad ? [`Projected health factor ${fmtWad(q.projected.healthWad, 2)} under Equora's 35% cap.`] : []),
            ...(apy === null ? [`Rate unavailable from XOXNO's indexer (${q.market.indexer.error}).`] : []),
          ],
          blockers: [...(gate ? [gate] : []), ...q.blockers],
          inApp: true, source: `Stellar RPC ledger ${q.market.ledger}, XOXNO controller; rate from XOXNO indexer`, observedAt: q.market.observedAt,
        };
      })().catch((e) => failed("xoxno", "Borrow natively on Stellar (XOXNO)", "NATIVE_STELLAR", `Stellar ${creditEnv}`, "XOXNO on Stellar", e)),

      // 3. Base Morpho, then Circle CCTP to Stellar.
      (async (): Promise<FundingRoute> => {
        const { gross, fee } = await grossForNet(cctpNet.raw6, (g) => chains.maxFee(cctp.mainnet.base.domain, cctp.mainnet.stellar.domain, g));
        const q = await adapter.quoteBorrow(o.base, 0n, gross);
        const apy = q.market.borrowApy;
        return {
          id: "base-morpho", label: "Borrow on Base (Morpho), bridge with CCTP", settlement: "CCTP", network: "Base mainnet → Stellar",
          netToAccount: fromCctp(gross - fee), gross: usd6(gross), fees: usd6(fee), borrowApy: apy, interest30d: interest30d(Number(usd6(gross)), apy).toFixed(6),
          steps: [`Borrow ${usd6(gross)} USDC on the Base page`, "Send it to Stellar on the Transfers page (Circle CCTP, about 15-20 minutes)", "Deposit into the credit account", "Repay later on Base, bridging back if needed"],
          risks: ["Variable rate.", "Your Base collateral can be liquidated by Morpho if its price falls.", "The bridge is asynchronous; funds arrive after Circle attests.",
            ...(cctpNet.excess7 > 0n ? [`Rounded up by ${fromRaw(cctpNet.excess7)} USDC to CCTP's 6 decimals.`] : [])],
          blockers: [...networkGap(), ...q.blockers],
          inApp: true, source: `Base block ${q.market.blockNumber}, Circle fee API`, observedAt: new Date(Number(q.market.blockTimestamp) * 1000).toISOString(),
        };
      })().catch((e) => failed("base-morpho", "Borrow on Base (Morpho), bridge with CCTP", "CCTP", "Base mainnet → Stellar", "Base RPC", e)),

      // 4. Solana Kamino, then Circle CCTP to Stellar.
      (async (): Promise<FundingRoute> => {
        const { kamino } = await import("./kamino");
        const snaps = await kamino.snapshots();
        const s = snaps[0];
        if (!s) throw new Error("no Kamino route");
        const { gross, fee } = await grossForNet(cctpNet.raw6, (g) => chains.maxFee(cctp.mainnet.solana.domain, cctp.mainnet.stellar.domain, g));
        const apy = s.usdc.borrowApy;
        return {
          id: "solana-kamino", label: "Borrow on Solana (Kamino), bridge with CCTP", settlement: "CCTP", network: "Solana mainnet → Stellar",
          netToAccount: fromCctp(gross - fee), gross: usd6(gross), fees: usd6(fee), borrowApy: apy, interest30d: interest30d(Number(usd6(gross)), apy).toFixed(6),
          steps: [`Borrow ${usd6(gross)} USDC against xStocks on the Solana page`, "Send it to Stellar on the Transfers page (Circle CCTP)", "Deposit into the credit account"],
          risks: ["Variable rate.", "Kamino can liquidate your xStocks collateral; tokenized stocks may be restricted where you live.", "The bridge is asynchronous."],
          blockers: [
            ...networkGap(),
            ...(o.solana ? [] : ["Link a Solana wallet first."]),
            ...(process.env.KAMINO_WRITE_ENABLED === "true" ? [] : ["Kamino borrowing is switched off on this deployment."]),
            ...(s.usdc.available < gross ? ["Kamino's USDC reserve has too little available."] : []),
            ...s.blockers,
          ],
          inApp: true, source: `Kamino, Solana slot ${s.slot}`, observedAt: new Date(s.blockTime * 1000).toISOString(),
        };
      })().catch((e) => failed("solana-kamino", "Borrow on Solana (Kamino), bridge with CCTP", "CCTP", "Solana mainnet → Stellar", "Kamino", e)),
    ]);
    return routes;
  };
}
