/**
 * Kamino K-Lend reads on Solana (plan V2 §3.2, §6). Read only: nothing here builds a transaction.
 * Every figure comes from the official SDK at one loaded slot, and every reserve is checked against
 * the reviewed registry by address, never by symbol. Transactions are built in kamino-tx.ts.
 */
import { address, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import { DEFAULT_RECENT_SLOT_DURATION_MS, getCurrentLedgerInstant, KaminoMarket, VanillaObligation, PROGRAM_ID } from "@kamino-finance/klend-sdk";
import type { KaminoRoute } from "../../config/src/markets";
import { KLEND_PROGRAM, SOLANA_USDC } from "../../config/src/markets";

/** Status values in the reserve config: only ACTIVE reserves may hold new risk. */
const ACTIVE = 0;

export interface KaminoRouteSnapshot {
  routeId: string;
  slot: bigint;
  blockTime: number;
  collateral: {
    symbol: string;
    /** USD per whole token from Kamino's oracle (decimal string). */
    price: string;
    priceAgeSeconds: number;
    /** Maximum initial LTV and the liquidation threshold, as percentages. Not the same thing. */
    ltvPct: number;
    liquidationPct: number;
    /** Raw mint units. */
    depositCap: bigint;
    deposited: bigint;
    depositRoom: bigint;
    status: number;
    tokenProgram: string;
  };
  usdc: {
    /** Raw units (6 decimals) of USDC in the reserve's vault. Shared by every xStocks route. */
    available: bigint;
    borrowed: bigint;
    borrowCap: bigint;
    borrowApy: number;
    utilization: number;
    /** 0 means no utilization block is configured. */
    utilizationLimitPct: number;
  };
  marketEmergency: boolean;
  marketBorrowDisabled: boolean;
  /** Empty means reads look healthy. Writes still need ENABLED_WRITE, simulation and the user's signature. */
  blockers: string[];
}

export interface KaminoPositionSnapshot {
  owner: string;
  obligation: string | null;
  slot: bigint;
  deposits: { reserve: string; symbol: string; amount: bigint; valueUsd: string }[];
  borrows: { reserve: string; symbol: string; amount: bigint; valueUsd: string }[];
  /** SDK obligation-level figures (UI definitions): never a Morpho-style formula. */
  loanToValue: string | null;
  liquidationLtv: string | null;
  borrowLimitUsd: string | null;
  /** Policy inputs: collateral that counts for borrowing, and debt after borrow factors (USD). "0" with no obligation. */
  collateralUsd: string;
  debtAdjustedUsd: string;
  /** True when the obligation holds anything outside Equora's registry: new risk must then be refused. */
  hasUnsupported: boolean;
}

const raw = (d: { floor(): { toFixed(n: number): string } }) => BigInt(d.floor().toFixed(0));

export function createKaminoReader(options: {
  rpc: Rpc<SolanaRpcApi>;
  routes: KaminoRoute[];
  /** Seconds before a price counts as stale for anything that increases risk. */
  maxPriceAgeSeconds?: number;
  /** Seconds to reuse a loaded market: one load is about 12 RPC-heavy seconds on a public node. */
  cacheSeconds?: number;
}) {
  const { rpc, routes, maxPriceAgeSeconds = 15 * 60, cacheSeconds = 30 } = options;
  if (PROGRAM_ID !== KLEND_PROGRAM) throw new Error("SDK program id differs from the registry");
  const markets = [...new Set(routes.map((r) => r.lendingMarket))];
  if (markets.length !== 1) throw new Error("this reader handles one lending market");
  const marketAddress = address(markets[0]!);
  let cached: { at: number; value: Promise<Loaded> } | null = null;

  type Loaded = Awaited<ReturnType<typeof loadFresh>>;
  async function loadFresh() {
    const market = await KaminoMarket.load(rpc as never, marketAddress, DEFAULT_RECENT_SLOT_DURATION_MS);
    if (!market) throw new Error("Kamino market not found");
    const instant = await getCurrentLedgerInstant(rpc as never);
    for (const r of routes) {
      const coll = market.getReserveByAddress(address(r.collateral.reserve));
      const usdc = market.getReserveByAddress(address(r.usdcReserve));
      if (!coll || !usdc) throw new Error(`${r.collateral.symbol}: reserve not in the market`);
      if (coll.state.lendingMarket !== marketAddress || usdc.state.lendingMarket !== marketAddress) throw new Error(`${r.collateral.symbol}: reserve belongs to another market`);
      if (coll.getLiquidityMint() !== r.collateral.mint) throw new Error(`${r.collateral.symbol}: collateral mint differs from the registry`);
      if (coll.getMintDecimals() !== r.collateral.decimals) throw new Error(`${r.collateral.symbol}: decimals differ from the registry`);
      if (usdc.getLiquidityMint() !== SOLANA_USDC || usdc.getMintDecimals() !== 6) throw new Error("USDC reserve does not hold native USDC");
    }
    return { market, instant };
  }
  function load(): Promise<Loaded> {
    const now = Date.now();
    if (!cached || now - cached.at > cacheSeconds * 1000) {
      const value = loadFresh();
      cached = { at: now, value };
      value.catch(() => { if (cached?.value === value) cached = null; });
    }
    return cached.value;
  }

  async function snapshots(): Promise<KaminoRouteSnapshot[]> {
    const { market, instant } = await load();
    const marketEmergency = market.state.emergencyMode !== 0;
    const marketBorrowDisabled = market.state.borrowDisabled !== 0;
    return routes.map((r) => {
      const coll = market.getReserveByAddress(address(r.collateral.reserve))!;
      const usdc = market.getReserveByAddress(address(r.usdcReserve))!;
      const cfg = coll.state.config;
      const priceAgeSeconds = Number(instant.blockTime) - Number(coll.state.liquidity.marketPriceLastUpdatedTs.toString());
      const depositCap = BigInt(cfg.depositLimit.toString());
      const deposited = raw(coll.getTotalSupply());
      const available = raw(usdc.getLiquidityAvailableAmount());
      const borrowed = raw(usdc.getBorrowedAmount());
      const borrowCap = BigInt(usdc.state.config.borrowLimit.toString());
      const utilizationLimitPct = usdc.state.config.utilizationLimitBlockBorrowingAbovePct;
      const utilization = available + borrowed > 0n ? Number((borrowed * 10_000n) / (available + borrowed)) / 10_000 : 0;
      const blockers = [
        ...(marketEmergency ? ["the Kamino market is in emergency mode"] : []),
        ...(marketBorrowDisabled ? ["borrowing is disabled on this Kamino market"] : []),
        ...(cfg.status !== ACTIVE ? ["this collateral reserve is not active"] : []),
        ...(cfg.loanToValuePct === 0 ? ["this token cannot be used as collateral"] : []),
        ...(usdc.state.config.status !== ACTIVE ? ["the USDC reserve is not active"] : []),
        ...(priceAgeSeconds > maxPriceAgeSeconds ? [`the price is ${Math.round(priceAgeSeconds / 60)} minutes old`] : []),
        ...(deposited >= depositCap ? ["the collateral deposit cap is full"] : []),
        ...(borrowed >= borrowCap ? ["the USDC borrow cap is reached"] : []),
        ...(utilizationLimitPct > 0 && utilization * 100 >= utilizationLimitPct ? ["USDC utilization is above the reserve's borrowing limit"] : []),
      ];
      return {
        routeId: r.routeId, slot: BigInt(instant.slot), blockTime: Number(instant.blockTime),
        collateral: {
          symbol: r.collateral.symbol, price: coll.getOracleMarketPrice().toString(), priceAgeSeconds,
          ltvPct: cfg.loanToValuePct, liquidationPct: cfg.liquidationThresholdPct,
          depositCap, deposited, depositRoom: depositCap > deposited ? depositCap - deposited : 0n,
          status: cfg.status, tokenProgram: coll.getLiquidityTokenProgram(),
        },
        usdc: { available, borrowed, borrowCap, borrowApy: usdc.totalBorrowAPY(instant), utilization, utilizationLimitPct },
        marketEmergency, marketBorrowDisabled, blockers,
      };
    });
  }

  /** The owner's standard (Vanilla) obligation in this market: never Multiply or leverage. */
  async function getPosition(owner: string): Promise<KaminoPositionSnapshot> {
    const { market, instant } = await load();
    const ob = await market.getObligationByWallet(address(owner) as Address, new VanillaObligation(PROGRAM_ID));
    const known = new Set([...routes.map((r) => r.collateral.reserve), ...routes.map((r) => r.usdcReserve)]);
    const symbolOf = (reserve: string) => market.getReserveByAddress(address(reserve))?.symbol ?? "unknown";
    if (!ob) return { owner, obligation: null, slot: BigInt(instant.slot), deposits: [], borrows: [], loanToValue: null, liquidationLtv: null, borrowLimitUsd: null, collateralUsd: "0", debtAdjustedUsd: "0", hasUnsupported: false };
    const list = (m: Map<Address, { amount: { floor(): { toFixed(n: number): string } }; marketValueRefreshed: { toString(): string } }>) =>
      [...m].map(([reserve, p]) => ({ reserve, symbol: symbolOf(reserve), amount: raw(p.amount), valueUsd: p.marketValueRefreshed.toString() }));
    const deposits = list(ob.deposits as never);
    const borrows = list(ob.borrows as never);
    const s = ob.refreshedStats;
    return {
      owner, obligation: ob.obligationAddress, slot: BigInt(instant.slot), deposits, borrows,
      loanToValue: s.loanToValue.toString(), liquidationLtv: s.liquidationLtv.toString(), borrowLimitUsd: s.borrowLimit.toString(),
      collateralUsd: s.userTotalCollateralDeposit.toString(), debtAdjustedUsd: s.userTotalBorrowBorrowFactorAdjusted.toString(),
      hasUnsupported: [...deposits, ...borrows].some((x) => !known.has(x.reserve)),
    };
  }

  /** The loaded market (cached), for the transaction builder. */
  const market = async () => (await load()).market;
  return { snapshots, getPosition, market };
}
