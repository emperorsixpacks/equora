/**
 * Route registry (plan V2 §3.3). One record per lending route, keyed by immutable identifiers.
 * Changed only by reviewed commits: never by the assistant, an API response or a user request.
 *
 * States: DISCOVERED -> VERIFIED_READ -> ENABLED_WRITE, plus SUSPENDED and DEPRECATED.
 * Only ENABLED_WRITE routes may produce executable calls, and mainnet writes still need
 * MAINNET_WRITE_ENABLED and the pilot wallet. Repay and withdraw stay available on every
 * route that holds a position, whatever its state, so an owner can always get out.
 */
import type { Address, Hex } from "viem";

export type RouteState = "DISCOVERED" | "VERIFIED_READ" | "ENABLED_WRITE" | "SUSPENDED" | "DEPRECATED";

export interface MorphoRoute {
  routeId: string;
  protocol: "morpho";
  network: "base";
  env: "mainnet";
  chainId: 8453;
  morpho: Address;
  marketId: Hex;
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  lltv: bigint;
  collateral: {
    symbol: string;
    name: string;
    decimals: number;
    /** Coinbase B20 token: raw balance settles; balance x uiMultiplier is the share count shown. */
    b20: boolean;
    /** What the token tracks, for display only. */
    exposure: string;
  };
  state: RouteState;
  /** Why the route is not ENABLED_WRITE, shown to users. */
  note?: string;
  /** Block of the last independent onchain check (scripts/verify-market.ts). */
  verifiedAtBlock: bigint;
}

const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const IRM = "0x46415998764C29aB2a25CbeA6254146D50D22687";

const morpho = (r: Omit<MorphoRoute, "routeId" | "protocol" | "network" | "env" | "chainId" | "morpho" | "loanToken" | "irm">): MorphoRoute => ({
  routeId: `morpho:8453:${r.marketId}`,
  protocol: "morpho", network: "base", env: "mainnet", chainId: 8453, morpho: MORPHO, loanToken: USDC, irm: IRM,
  ...r,
});

export const morphoRoutes: MorphoRoute[] = [
  morpho({
    marketId: "0x4440abd9eff38ebf76b8f64c074682acef8c89e77555075478a7582883206604",
    collateralToken: "0x9c5c365e764829876243d0b289733b9d2b729685",
    oracle: "0x98c27f1c7772d66bcf837f0b8a435a31e6e85b6d",
    lltv: 770000000000000000n,
    collateral: { symbol: "deSPXA", name: "S&P 500 DeFi (Centrifuge)", decimals: 18, b20: false, exposure: "S&P 500" },
    state: "ENABLED_WRITE",
    verifiedAtBlock: 74480770n,
  }),
  morpho({
    marketId: "0xae1a30486234bf7e7ac166c7c03d9bc5f2cd8a39be2c48e73c665ac7148c3c28",
    collateralToken: "0xb200000000000000000000C2e324d24d7eEcd1fb",
    oracle: "0xEcC5c9bf18CB2CfC94C2f7EFf8BDd5837A60AB0e",
    lltv: 625000000000000000n,
    collateral: { symbol: "AAPLc", name: "Apple Inc.", decimals: 8, b20: true, exposure: "Apple" },
    state: "ENABLED_WRITE",
    verifiedAtBlock: 74480770n,
  }),
  morpho({
    marketId: "0xb4b42dd66cef25614b94510a910d54b2c148e7621d22b4271566724beda63d13",
    collateralToken: "0xb20000000000000000000078ee7ce2fE4908108C",
    oracle: "0x4F698C04d01d9CebCDd9494c189aBdD6C5453f84",
    lltv: 625000000000000000n,
    collateral: { symbol: "NVDAc", name: "NVIDIA Corporation", decimals: 8, b20: true, exposure: "NVIDIA" },
    state: "VERIFIED_READ",
    note: "Read only: under 100 USDC is free to borrow in this market.",
    verifiedAtBlock: 74480770n,
  }),
  morpho({
    marketId: "0xce983b9ee6344e16ebbcc66812f23caafc63ae83fcc14fa29b66c7e69e9cecf6",
    collateralToken: "0xb2000000000000000000007b9fcbd005511aCBd5",
    oracle: "0x9079857a2b5FFfC3d87052b11b866a185B4A6483",
    lltv: 625000000000000000n,
    collateral: { symbol: "SPCXc", name: "Space Exploration Technologies Corp.", decimals: 8, b20: true, exposure: "SpaceX" },
    state: "VERIFIED_READ",
    note: "Read only until it has its own fork test.",
    verifiedAtBlock: 74480770n,
  }),
];

export const defaultRouteId = morphoRoutes[0]!.routeId;

export function morphoRoute(routeId: string | null | undefined): MorphoRoute {
  const r = morphoRoutes.find((x) => x.routeId === (routeId || defaultRouteId));
  if (!r) throw new Error("unknown route");
  return r;
}

/** May this route prepare risk-increasing calls (supply, borrow)? */
export const canIncreaseRisk = (r: { state: RouteState }) => r.state === "ENABLED_WRITE";
/** May an owner repay or withdraw here? Always, unless the route was never readable. */
export const canExit = (r: { state: RouteState }) => r.state !== "DISCOVERED";

/** The adapter's market input for a route. */
export const morphoMarketConfig = (r: MorphoRoute) => ({
  chainId: r.chainId, morpho: r.morpho, marketId: r.marketId, loanToken: r.loanToken,
  collateralToken: r.collateralToken, oracle: r.oracle, irm: r.irm, lltv: r.lltv,
  collateralSymbol: r.collateral.symbol, collateralDecimals: r.collateral.decimals, b20: r.collateral.b20,
});

/**
 * Kamino K-Lend routes on Solana (plan V2 §3.2): one xStock collateral reserve against the xStocks
 * market's native USDC reserve. All nine share one USDC pool: never add their liquidity together.
 */
export interface KaminoRoute {
  routeId: string;
  protocol: "kamino";
  network: "solana";
  env: "mainnet";
  program: string;
  lendingMarket: string;
  usdcReserve: string;
  usdcMint: string;
  collateral: { symbol: string; exposure: string; mint: string; reserve: string; decimals: number };
  state: RouteState;
  note?: string;
  /** Slot of the last independent check (scripts/verify-kamino.ts). */
  verifiedAtSlot: bigint;
}

export const KLEND_PROGRAM = "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD";
export const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const XSTOCKS_MARKET = "5wJeMrUYECGq41fxRESKALVcHnNX26TAWy4W98yULsua";
const XSTOCKS_USDC_RESERVE = "97zoywd8mPZsGTg8q1wdD2Wgkdrs2tqusp1Qqcxbyj7E";

const kamino = (symbol: string, exposure: string, mint: string, reserve: string, verifiedAtSlot: bigint): KaminoRoute => ({
  routeId: `kamino:solana:${XSTOCKS_MARKET}:${reserve}:${XSTOCKS_USDC_RESERVE}`,
  protocol: "kamino", network: "solana", env: "mainnet", program: KLEND_PROGRAM,
  lendingMarket: XSTOCKS_MARKET, usdcReserve: XSTOCKS_USDC_RESERVE, usdcMint: SOLANA_USDC,
  collateral: { symbol, exposure, mint, reserve, decimals: 8 },
  state: "VERIFIED_READ",
  note: "Supplying and borrowing on Kamino are not switched on in Equora yet. Repay and withdraw stay open.",
  verifiedAtSlot,
});

// Verified at slot 485257092 by the plan's evidence file, then re-read with the official SDK.
export const kaminoRoutes: KaminoRoute[] = [
  kamino("SPYx", "S&P 500", "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W", "UvXjBuC7YZYaGB9Rn1PpBD1GySmjzunXgE8Zev9ua8d", 485257092n),
  kamino("QQQx", "Nasdaq-100", "Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ", "2jerdAXR8r2B6z3P7P6VgSiePQX7wqcpbEqdDbm8mgeB", 485257092n),
  kamino("NVDAx", "NVIDIA", "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh", "7B66Az3tJhAo4bLkX8PzTixQ9ZGyHkkjxfVLhF26sP5q", 485257092n),
  kamino("TSLAx", "Tesla", "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB", "5iTiczqgUegqA3PpoNpotizMbY9n1sRWr3oL6igKvWuf", 485257092n),
  kamino("AAPLx", "Apple", "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp", "CKJbqakbPGyhziowm19LPYz636UszuezfkitmpRtcLSH", 485257092n),
  kamino("GOOGLx", "Alphabet", "XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN", "4wg6rEkGgHaEuxMduP46C1xFZ24Lnp5YgdNkZAHxFzsN", 485257092n),
  kamino("HOODx", "Robinhood", "XsvNBAYkrDRNhA7wPHQfX3ZUXZyZLdnCQDfHZ56bzpg", "4UBJu5Xp1aziV9frBQBhc1RnKrgXHAWHYejQytkYr8gq", 485257092n),
  kamino("CRCLx", "Circle", "XsueG8BtpquVJX9LVLLEGuViXUungE6WmK5YZ3p3bd1", "57qagnQFuWw1seEqi6Z5JBvkm5xH5svdmq9dtqxG1rYy", 485257092n),
  kamino("MSTRx", "Strategy", "XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ", "Cwy2WJoswCMyfPtWTrmiaDLXC3phz3qwr1TaT4kaSAyD", 485257092n),
];

export function kaminoRoute(routeId: string): KaminoRoute {
  const r = kaminoRoutes.find((x) => x.routeId === routeId);
  if (!r) throw new Error("unknown route");
  return r;
}
