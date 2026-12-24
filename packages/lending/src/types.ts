import type { Address, Hex } from "viem";

export type Raw = bigint;

export interface Policy {
  /** Equora's own LTV ceiling (WAD). A preparation rule only; Morpho enforces its LLTV, not this. */
  policyLtv: Raw;
  /** Ceiling on a wallet's total debt, in USDC base units. */
  loanCap: Raw;
  maxSnapshotAgeSeconds: number;
  callTtlSeconds: number;
}

export interface MarketSnapshot {
  blockNumber: bigint;
  blockTimestamp: bigint;
  /** null when the oracle read fails: risk-increasing actions are then blocked. */
  price: Raw | null;
  priceError: string | null;
  stale: boolean;
  totalSupplyAssets: Raw;
  totalBorrowAssets: Raw;
  liquidity: Raw;
  borrowApy: number;
  lltv: Raw;
}

export interface PositionSnapshot {
  owner: Address;
  market: MarketSnapshot;
  collateral: Raw;
  borrowShares: Raw;
  /** Accrued debt, rounded up. */
  debt: Raw;
  collateralBalance: Raw;
  loanBalance: Raw;
  /** null without a price. */
  value: Raw | null;
  ltv: Raw | null;
  healthFactor: Raw | null;
  liquidatable: boolean | null;
  collateralDecimals: number;
  /** B20 only (WAD): share count shown = raw balance x uiMultiplier / 1e18. Settlement and value use raw units. */
  uiMultiplier: Raw | null;
}

export interface BorrowQuote {
  maxBorrow: Raw;
  requested: Raw;
  projectedDebt: Raw;
  projectedLtv: Raw | null;
  projectedHealthFactor: Raw | null;
  /** Empty means the request may be prepared. Simulation is still mandatory. */
  blockers: string[];
  market: MarketSnapshot;
  expiresAt: number;
}

export interface UnsignedCall {
  chainId: number;
  from: Address;
  to: Address;
  data: Hex;
  value: 0n;
  /** Unix seconds. */
  expiresAt: number;
  summary: string;
}

export interface LendingAdapter {
  getMarket(): Promise<MarketSnapshot>;
  getPosition(owner: Address): Promise<PositionSnapshot>;
  /** Accrued debt only, rounded up. Cheap: used to total the pilot cap across routes. */
  debtOf(owner: Address): Promise<Raw>;
  quoteBorrow(owner: Address, collateralDelta: Raw, amount: Raw): Promise<BorrowQuote>;
  prepareSupply(owner: Address, amount: Raw): Promise<UnsignedCall[]>;
  prepareBorrow(owner: Address, amount: Raw): Promise<UnsignedCall[]>;
  prepareRepay(owner: Address, mode: "partial" | "full", amount?: Raw): Promise<UnsignedCall[]>;
  prepareWithdraw(owner: Address, amount: Raw): Promise<UnsignedCall[]>;
  /** Run immediately before asking the wallet to sign each call. */
  simulate(call: UnsignedCall): Promise<void>;
}
