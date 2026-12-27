import "server-only";
import { formatUnits, type Address } from "viem";
import { cctp } from "../../../packages/config/src/index";
import { fromRaw } from "../../../packages/credit/src/index";
import { fromCctp, grossForNet, interest30d, toCctp, type FundingRoute } from "../../../packages/credit/src/funding";
import type { Router } from "../../../packages/credit/src/service";
import { chains } from "./bridge";
import { creditEnv } from "./credit";
import { adapter } from "./server";

const XOXNO = "https://api.xoxno.com/stellar-lending/v1/assets?usage=borrow";
const XOXNO_USDC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const usd6 = (raw: bigint) => formatUnits(raw, 6);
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

      // 2. Native Stellar borrowing on XOXNO: no bridge. Read-only until the XOXNO adapter ships.
      (async (): Promise<FundingRoute> => {
        const res = await fetch(XOXNO, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
        if (!res.ok) throw new Error(`XOXNO HTTP ${res.status}`);
        const assets = (await res.json()) as { sac: string; hubId: number; borrowApy: number; priceStatus?: { stale?: boolean; valid?: boolean }; indexedLedger?: number; indexedAt?: number; spokes?: { spokeId: number; spokeName: string; borrowCapacity: { amountRaw: string }; canBorrow: boolean }[] }[];
        const usdc = assets.find((a) => a.sac === XOXNO_USDC && a.hubId === 1);
        if (!usdc) throw new Error("USDC on the Core hub is not listed");
        const spoke = usdc.spokes?.find((s) => s.spokeId === 1);
        const capacity = BigInt(spoke?.borrowCapacity.amountRaw ?? "0");
        const amount = Number(fromRaw(net));
        return {
          id: "xoxno", label: "Borrow natively on Stellar (XOXNO)", settlement: "NATIVE_STELLAR", network: "Stellar mainnet",
          netToAccount: net, gross: fromRaw(net), fees: "0", borrowApy: usdc.borrowApy, interest30d: interest30d(amount, usdc.borrowApy).toFixed(7),
          steps: ["Supply XLM collateral to XOXNO's Core hub (Blue Chip spoke)", `Borrow ${fromRaw(net)} USDC to your Stellar wallet`, "Deposit it into the credit account", "Repay XOXNO directly on Stellar, no bridge"],
          risks: ["Variable rate.", "XOXNO can liquidate your XLM collateral if its value falls; Equora cannot stop that.", "Rates and capacity are from XOXNO's indexer, not yet checked on chain by Equora."],
          blockers: [
            ...networkGap(),
            "Borrowing on XOXNO from inside Equora is not live yet; this is a quote for comparison.",
            ...(spoke?.canBorrow === false || capacity < net ? ["XOXNO reports too little USDC to borrow on this spoke."] : []),
            ...(usdc.priceStatus?.stale || usdc.priceStatus?.valid === false ? ["XOXNO's price data is stale."] : []),
            ...(usdc.indexedAt && Date.now() - usdc.indexedAt > 30 * 60_000 ? [`XOXNO's index is ${((Date.now() - usdc.indexedAt) / 3_600_000).toFixed(1)} hours old; figures may have moved.`] : []),
          ],
          inApp: false, source: `XOXNO API, ledger ${usdc.indexedLedger ?? "?"}`, observedAt: usdc.indexedAt ? new Date(usdc.indexedAt).toISOString() : now(),
        };
      })().catch((e) => failed("xoxno", "Borrow natively on Stellar (XOXNO)", "NATIVE_STELLAR", "Stellar mainnet", "XOXNO API", e)),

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
