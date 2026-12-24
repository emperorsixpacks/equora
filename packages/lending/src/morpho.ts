import { Market, MarketParams } from "@morpho-org/blue-sdk";
import {
  encodeAbiParameters, encodeFunctionData, formatUnits, getAddress, isAddressEqual, keccak256, parseAbi,
  type Address, type Hex, type PublicClient,
} from "viem";
import { assess, quoteableBorrow, WAD } from "../../risk/src/index";
import type { LendingAdapter, MarketSnapshot, Policy, PositionSnapshot, Raw, UnsignedCall } from "./types";

export interface MarketConfig {
  chainId: number;
  morpho: Address;
  marketId: Hex;
  loanToken: Address;
  collateralToken: Address;
  oracle: Address;
  irm: Address;
  lltv: bigint;
  /** Shown in call summaries. Defaults suit deSPXA. */
  collateralSymbol?: string;
  collateralDecimals?: number;
  /** Coinbase B20 token: read uiMultiplier for the share count shown. Never used for value. */
  b20?: boolean;
}

export const pilotPolicy: Policy = {
  policyLtv: (35n * WAD) / 100n,
  loanCap: 25_000_000n, // 25 USDC
  maxSnapshotAgeSeconds: 60,
  callTtlSeconds: 300,
};

const PARAMS = "(address loanToken,address collateralToken,address oracle,address irm,uint256 lltv)";
export const morphoAbi = parseAbi([
  "function idToMarketParams(bytes32) view returns (address,address,address,address,uint256)",
  "function market(bytes32) view returns (uint128,uint128,uint128,uint128,uint128,uint128)",
  "function position(bytes32,address) view returns (uint256,uint128,uint128)",
  `function supplyCollateral(${PARAMS} params,uint256 assets,address onBehalf,bytes data)`,
  `function borrow(${PARAMS} params,uint256 assets,uint256 shares,address onBehalf,address receiver) returns (uint256,uint256)`,
  `function repay(${PARAMS} params,uint256 assets,uint256 shares,address onBehalf,bytes data) returns (uint256,uint256)`,
  `function withdrawCollateral(${PARAMS} params,uint256 assets,address onBehalf,address receiver)`,
]);
export const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
]);
const oracleAbi = parseAbi(["function price() view returns (uint256)"]);
const b20Abi = parseAbi(["function uiMultiplier() view returns (uint256)"]);
const irmAbi = parseAbi(["function rateAtTarget(bytes32) view returns (int256)"]);

const usdc = (x: bigint) => `${formatUnits(x, 6)} USDC`;
const positive = (x: bigint | undefined, what: string): bigint => {
  if (x === undefined || x <= 0n) throw new Error(`${what} must be positive`);
  return x;
};

export function createMorphoAdapter(options: {
  client: PublicClient;
  market: MarketConfig;
  policy?: Policy;
  /** Unix seconds; overridable so tests on a fork can follow chain time. */
  now?: () => number | Promise<number>;
  /** The owner's debt on Equora's other routes, so the pilot cap is one total, not one per market. */
  otherDebt?: (owner: Address) => Promise<bigint>;
  /**
   * Read this many blocks behind the head. Public RPC URLs balance across nodes that may not all
   * have the newest block yet, which fails reads pinned to it. 2 blocks is about 4 seconds on Base.
   */
  lagBlocks?: bigint;
}): LendingAdapter {
  const { client, market: cfg, policy = pilotPolicy, now = () => Math.floor(Date.now() / 1000), otherDebt = async () => 0n, lagBlocks = 0n } = options;
  const collateralDecimals = cfg.collateralDecimals ?? 18;
  const shares = (x: bigint) => `${formatUnits(x, collateralDecimals)} ${cfg.collateralSymbol ?? "deSPXA"}`;
  const params = {
    loanToken: cfg.loanToken, collateralToken: cfg.collateralToken,
    oracle: cfg.oracle, irm: cfg.irm, lltv: cfg.lltv,
  };
  const reconstructed = keccak256(encodeAbiParameters(
    [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
    [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv],
  ));
  if (reconstructed !== cfg.marketId) throw new Error("manifest market id does not match its parameters");

  /** Every value below comes from one block, and the manifest is re-checked against the chain. */
  async function load() {
    if ((await client.getChainId()) !== cfg.chainId) throw new Error(`wrong chain: expected ${cfg.chainId}`);
    const block = lagBlocks > 0n ? await client.getBlock({ blockNumber: (await client.getBlockNumber()) - lagBlocks }) : await client.getBlock();
    const at = { blockNumber: block.number };
    const onchain = await client.readContract({ address: cfg.morpho, abi: morphoAbi, functionName: "idToMarketParams", args: [cfg.marketId], ...at });
    const [loan, collateral, oracle, irm, lltv] = onchain;
    if (!isAddressEqual(loan, params.loanToken) || !isAddressEqual(collateral, params.collateralToken)
      || !isAddressEqual(oracle, params.oracle) || !isAddressEqual(irm, params.irm) || lltv !== params.lltv)
      throw new Error("onchain market parameters differ from the manifest");

    const [supplyAssets, supplyShares, borrowAssets, borrowShares, lastUpdate, fee] =
      await client.readContract({ address: cfg.morpho, abi: morphoAbi, functionName: "market", args: [cfg.marketId], ...at });
    const rateAtTarget = await client.readContract({ address: cfg.irm, abi: irmAbi, functionName: "rateAtTarget", args: [cfg.marketId], ...at });
    let price: bigint | null = null;
    let priceError: string | null = null;
    try {
      price = await client.readContract({ address: cfg.oracle, abi: oracleAbi, functionName: "price", ...at });
      if (price <= 0n) { price = null; priceError = "oracle returned zero"; }
    } catch (e) {
      priceError = (e as Error).message.split("\n")[0]!;
    }

    const raw = new Market({
      params: new MarketParams(params),
      totalSupplyAssets: supplyAssets, totalSupplyShares: supplyShares,
      totalBorrowAssets: borrowAssets, totalBorrowShares: borrowShares,
      lastUpdate, fee, rateAtTarget, price: price ?? undefined,
    });
    const accrued = raw.accrueInterest(block.timestamp);
    const snapshot: MarketSnapshot = {
      blockNumber: block.number, blockTimestamp: block.timestamp, price, priceError,
      stale: (await now()) - Number(block.timestamp) > policy.maxSnapshotAgeSeconds,
      totalSupplyAssets: accrued.totalSupplyAssets, totalBorrowAssets: accrued.totalBorrowAssets,
      liquidity: accrued.liquidity, borrowApy: Number(accrued.getBorrowApy(block.timestamp)), lltv: cfg.lltv,
    };
    return { at, raw, accrued, snapshot };
  }

  async function loadPosition(owner: Address) {
    const m = await load();
    const [, borrowShares, collateral] = await client.readContract({ address: cfg.morpho, abi: morphoAbi, functionName: "position", args: [cfg.marketId, owner], ...m.at });
    const balance = (token: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [owner], ...m.at });
    const debt = m.accrued.toBorrowAssets(borrowShares, "Up");
    let uiMultiplier: bigint | null = null;
    if (cfg.b20) uiMultiplier = await client.readContract({ address: cfg.collateralToken, abi: b20Abi, functionName: "uiMultiplier", ...m.at }).catch(() => null);
    const risk = m.snapshot.price === null ? null : assess(collateral, debt, m.snapshot.price, cfg.lltv, policy.policyLtv);
    const position: PositionSnapshot = {
      owner: getAddress(owner), market: m.snapshot, collateral, borrowShares, debt,
      collateralBalance: await balance(cfg.collateralToken), loanBalance: await balance(cfg.loanToken),
      value: risk?.value ?? null, ltv: risk?.ltv ?? null,
      healthFactor: risk?.healthFactor ?? null, liquidatable: risk?.liquidatable ?? null,
      collateralDecimals, uiMultiplier,
    };
    return { ...m, position };
  }

  /** Why a risk-increasing action must not be offered. */
  const unsafe = (s: MarketSnapshot) => [
    ...(s.price === null ? [`oracle unavailable: ${s.priceError}`] : []),
    ...(s.stale ? ["market snapshot is stale"] : []),
  ];

  async function calls(owner: Address, list: [to: Address, data: Hex, summary: string][]): Promise<UnsignedCall[]> {
    const expiresAt = (await now()) + policy.callTtlSeconds;
    return list.map(([to, data, summary]) => ({ chainId: cfg.chainId, from: getAddress(owner), to, data, value: 0n, expiresAt, summary }));
  }
  const approve = (amount: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [cfg.morpho, amount] });

  async function quoteBorrow(owner: Address, collateralDelta: Raw, amount: Raw) {
    if (collateralDelta < 0n) throw new Error("collateral delta cannot be negative");
    const { position: p, snapshot } = await loadPosition(owner);
    const blockers = unsafe(snapshot);
    if (amount <= 0n) blockers.push("amount must be positive");
    if (collateralDelta > p.collateralBalance) blockers.push("insufficient collateral balance");

    let maxBorrow = 0n;
    let projectedLtv: bigint | null = null;
    let projectedHealthFactor: bigint | null = null;
    const projectedDebt = p.debt + amount;
    if (snapshot.price !== null) {
      const collateral = p.collateral + collateralDelta;
      const before = assess(collateral, p.debt, snapshot.price, cfg.lltv, policy.policyLtv);
      // One unit of slack: Morpho rounds the new debt shares up.
      const capLeft = policy.loanCap - p.debt - (await otherDebt(owner)) - 1n;
      const headroom = { onchainHeadroom: before.onchainHeadroom - 1n, policyHeadroom: before.policyHeadroom - 1n };
      maxBorrow = quoteableBorrow(headroom, snapshot.liquidity, capLeft, policy.loanCap);
      const after = assess(collateral, projectedDebt, snapshot.price, cfg.lltv, policy.policyLtv);
      projectedLtv = after.ltv;
      projectedHealthFactor = after.healthFactor;
      if (amount > headroom.onchainHeadroom) blockers.push("exceeds the market's liquidation LTV");
      if (amount > headroom.policyHeadroom) blockers.push("exceeds Equora's LTV cap");
      if (amount > capLeft) blockers.push("exceeds the pilot loan cap");
    }
    if (amount > snapshot.liquidity) blockers.push("exceeds available liquidity");
    return { maxBorrow, requested: amount, projectedDebt, projectedLtv, projectedHealthFactor, blockers, market: snapshot, expiresAt: (await now()) + policy.callTtlSeconds };
  }

  return {
    getMarket: async () => (await load()).snapshot,
    getPosition: async (owner) => (await loadPosition(owner)).position,
    async debtOf(owner) {
      const [, borrowShares] = await client.readContract({ address: cfg.morpho, abi: morphoAbi, functionName: "position", args: [cfg.marketId, owner] });
      if (borrowShares === 0n) return 0n;
      return (await load()).accrued.toBorrowAssets(borrowShares, "Up");
    },
    quoteBorrow,

    async prepareSupply(owner, amount) {
      positive(amount, "collateral amount");
      const { position } = await loadPosition(owner);
      if (amount > position.collateralBalance) throw new Error("insufficient collateral balance");
      return calls(owner, [
        [cfg.collateralToken, approve(amount), `Allow Morpho to take ${shares(amount)}`],
        [cfg.morpho, encodeFunctionData({ abi: morphoAbi, functionName: "supplyCollateral", args: [params, amount, owner, "0x"] }), `Supply ${shares(amount)} as collateral`],
      ]);
    },

    async prepareBorrow(owner, amount) {
      const quote = await quoteBorrow(owner, 0n, amount);
      if (quote.blockers.length) throw new Error(`borrow blocked: ${quote.blockers.join("; ")}`);
      return calls(owner, [
        [cfg.morpho, encodeFunctionData({ abi: morphoAbi, functionName: "borrow", args: [params, amount, 0n, owner, owner] }), `Borrow ${usdc(amount)} to your wallet`],
      ]);
    },

    // Repayment never depends on the oracle or on snapshot freshness.
    async prepareRepay(owner, mode, amount) {
      const { position: p, raw } = await loadPosition(owner);
      if (p.borrowShares === 0n) throw new Error("no debt to repay");
      const repay = (assets: bigint, shares: bigint) =>
        encodeFunctionData({ abi: morphoAbi, functionName: "repay", args: [params, assets, shares, owner, "0x"] });

      if (mode === "partial") {
        const assets = positive(amount, "repay amount");
        if (assets >= p.debt) throw new Error("amount covers the whole debt: use full repayment");
        if (assets > p.loanBalance) throw new Error("insufficient USDC balance");
        return calls(owner, [
          [cfg.loanToken, approve(assets), `Allow Morpho to take ${usdc(assets)}`],
          [cfg.morpho, repay(assets, 0n), `Repay ${usdc(assets)}`],
        ]);
      }

      // Full repayment is by shares. Price in interest up to the latest time these calls can execute.
      const worstCase = raw.accrueInterest(BigInt((await now()) + 2 * policy.callTtlSeconds)).toBorrowAssets(p.borrowShares, "Up");
      if (worstCase > p.loanBalance) throw new Error(`insufficient USDC balance: need ${usdc(worstCase)}`);
      const buffer = worstCase / 1000n > 1000n ? worstCase / 1000n : 1000n;
      return calls(owner, [
        [cfg.loanToken, approve(worstCase + buffer), `Allow Morpho to take up to ${usdc(worstCase + buffer)}`],
        [cfg.morpho, repay(0n, p.borrowShares), `Repay the whole debt, about ${usdc(p.debt)}`],
        [cfg.loanToken, approve(0n), "Revoke the unused USDC allowance"],
      ]);
    },

    async prepareWithdraw(owner, amount) {
      positive(amount, "withdraw amount");
      const { position: p, snapshot } = await loadPosition(owner);
      if (amount > p.collateral) throw new Error("more than the supplied collateral");
      if (p.borrowShares > 0n) {
        const blockers = unsafe(snapshot);
        if (blockers.length) throw new Error(`withdraw blocked: ${blockers.join("; ")}`);
        const after = assess(p.collateral - amount, p.debt, snapshot.price!, cfg.lltv, policy.policyLtv);
        if (after.ltv === null || after.ltv > policy.policyLtv) throw new Error("withdraw blocked: would exceed Equora's LTV cap");
      }
      return calls(owner, [
        [cfg.morpho, encodeFunctionData({ abi: morphoAbi, functionName: "withdrawCollateral", args: [params, amount, owner, owner] }), `Withdraw ${shares(amount)} to your wallet`],
      ]);
    },

    async simulate(call) {
      if (call.chainId !== (await client.getChainId())) throw new Error("wallet is on the wrong chain");
      if ((await now()) > call.expiresAt) throw new Error("prepared call has expired: request a new one");
      await client.call({ account: call.from, to: call.to, data: call.data, value: call.value });
    },
  };
}
