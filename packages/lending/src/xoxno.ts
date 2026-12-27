/**
 * XOXNO native Stellar lending: XLM collateral (Core hub 1, Blue Chip spoke 1) → native USDC debt.
 * No bridge. Addresses come from the official SDK deployment manifest and are checked against the
 * chain; every quote reads the controller, price indexes and the owner's accounts fresh from Soroban.
 * The XOXNO API is used only for the variable rate and shared hub headroom, labelled as indexer data.
 * Everything returned is unsigned XDR for the owner's wallet. Nothing here signs.
 */
import { Account, Address, Asset, Contract, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  STELLAR_WITHDRAW_ALL, buildStellarBorrowTx, buildStellarRepayTx, buildStellarSupplyTx, buildStellarWithdrawTx, getStellarDeployment,
  mapSorobanError, prepareStellarBuiltTx, type StellarNetwork,
} from "@xoxno/sdk-js/stellar-lending";

export const HUB = 1;
export const SPOKE = 1; // Blue Chip
const WAD = 10n ** 18n;
const BPS = 10_000n;
const UNIT = 10_000_000n; // XLM and USDC both have 7 decimals on Stellar
const MAX_I128 = (1n << 127n) - 1n;
/** XLM the owner keeps for fees and reserves after supplying. */
export const XLM_FEE_RESERVE = 5n * UNIT;

export interface XoxnoPolicy {
  /** Equora's own cap on debt / collateral value, in bps (35% for the pilot). Stricter than XOXNO's LTV. */
  appLtvBps: bigint;
  /** Ceiling on new borrowing through Equora, raw 7-decimal USDC; null means none (testnet). */
  pilotCap: bigint | null;
}

export class XoxnoError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

export interface AssetConfig {
  ltvBps: number; liquidationBps: number; paused: boolean; frozen: boolean; borrowable: boolean; collateral: boolean;
  supplyCap: bigint; borrowCap: bigint;
}
export interface PriceView { priceWad: bigint; valid: boolean; stale: boolean; deviation: boolean; timestamp: number }
export interface XoxnoMarket {
  network: StellarNetwork; controller: string; pool: string; xlm: string; usdc: string;
  xlmConfig: AssetConfig; usdcConfig: AssetConfig; xlmPrice: PriceView; usdcPrice: PriceView;
  /** LTV-weighted collateral XOXNO requires before any debt, in USD (18 decimals). */
  minCollateralUsdWad: bigint;
  ledger: number; observedAt: string;
  indexer: { borrowApy: number | null; hubBorrowCapacity: bigint | null; indexedAt: string | null; error: string | null };
  blockers: string[];
}
export interface XoxnoAccount {
  id: string; spoke: number; collateralXlm: bigint; debtUsdc: bigint;
  collateralUsdWad: bigint; ltvCollateralUsdWad: bigint; debtUsdWad: bigint; healthWad: bigint | null; liquidatable: boolean;
}
export interface XoxnoQuote {
  accountId: string | null; supplyXlm: bigint; borrowUsdc: bigint;
  projected: { collateralUsdWad: bigint; debtUsdWad: bigint; ltvBps: number | null; healthWad: bigint | null; liquidationPriceWad: bigint | null };
  /** XLM to supply (raw) so this borrow fits Equora's cap and XOXNO's floor, given what is already supplied. */
  xlmNeeded: bigint;
  maxBorrowUsdc: bigint;
  blockers: string[];
  market: XoxnoMarket;
  expiresAt: number;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const big = (v: unknown) => BigInt(v as string | number | bigint);

export function createXoxno(o: { network: StellarNetwork; rpcUrl: string; usdcIssuer: string; policy: XoxnoPolicy; apiUrl?: string; fetcher?: typeof fetch }) {
  const dep = getStellarDeployment(o.network);
  const server = new rpc.Server(o.rpcUrl, { allowHttp: o.rpcUrl.startsWith("http://") });
  const xlm = Asset.native().contractId(dep.passphrase);
  const usdc = new Asset("USDC", o.usdcIssuer).contractId(dep.passphrase);
  const apiUrl = o.apiUrl ?? (o.network === "mainnet" ? "https://api.xoxno.com" : "https://testnet-api.xoxno.com");
  const fetcher = o.fetcher ?? fetch;

  const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
  const u64 = (v: bigint | string) => nativeToScVal(BigInt(v), { type: "u64" });
  const key = (asset: string) => xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("asset"), val: new Address(asset).toScVal() }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("hub_id"), val: u32(HUB) }),
  ]);

  async function view(contract: string, method: string, ...args: xdr.ScVal[]) {
    const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), { fee: "100", networkPassphrase: dep.passphrase })
      .addOperation(new Contract(contract).call(method, ...args)).setTimeout(60).build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new XoxnoError("READ_FAILED", `${method}: ${sim.error.split("\n")[0]!.slice(0, 160)}`);
    return { value: scValToNative(sim.result!.retval), ledger: sim.latestLedger };
  }
  const config = (v: any): AssetConfig => ({
    ltvBps: Number(v.loan_to_value), liquidationBps: Number(v.liquidation_threshold), paused: v.paused, frozen: v.frozen,
    borrowable: v.is_borrowable, collateral: v.is_collateralizable, supplyCap: big(v.supply_cap), borrowCap: big(v.borrow_cap),
  });
  const price = (v: any): PriceView => ({ priceWad: big(v.price_wad), valid: v.valid, stale: v.stale, deviation: v.deviation, timestamp: Number(v.price_timestamp) });

  async function indexer(): Promise<XoxnoMarket["indexer"]> {
    try {
      const res = await fetcher(`${apiUrl}/stellar-lending/v1/assets?usage=borrow`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = (await res.json()) as { sac: string; hubId: number; borrowApy: number; indexedAt?: number; spokes?: { spokeId: number; borrowCapacity: { amountRaw: string } }[] }[];
      const a = list.find((x) => x.sac === usdc && x.hubId === HUB);
      if (!a) throw new Error("USDC not listed");
      // The same hub headroom repeats on every spoke: read it once, never sum it.
      const cap = a.spokes?.find((s) => s.spokeId === SPOKE)?.borrowCapacity.amountRaw;
      return { borrowApy: a.borrowApy, hubBorrowCapacity: cap ? BigInt(cap) : null, indexedAt: a.indexedAt ? new Date(a.indexedAt).toISOString() : null, error: null };
    } catch (e) {
      return { borrowApy: null, hubBorrowCapacity: null, indexedAt: null, error: (e as Error).message };
    }
  }

  /** The manifest says where XOXNO lives; the chain must agree before anything is built. */
  let verified: Promise<void> | null = null;
  const verify = () => (verified ??= (async () => {
    const pool = String((await view(dep.lendingController, "get_pool_address")).value);
    if (pool !== dep.lendingPool) throw new XoxnoError("DEPLOYMENT_MISMATCH", "XOXNO's controller reports a different pool than its manifest.");
    const oracle = String((await view(dep.lendingController, "price_aggregator")).value);
    if (oracle !== dep.priceAggregator) throw new XoxnoError("DEPLOYMENT_MISMATCH", "XOXNO's controller reports a different price aggregator than its manifest.");
  })().catch((e) => { verified = null; throw e; }));

  async function market(): Promise<XoxnoMarket> {
    await verify();
    const [x, u, idx, min, api] = await Promise.all([
      view(dep.lendingController, "get_spoke_asset", u32(SPOKE), key(xlm)),
      view(dep.lendingController, "get_spoke_asset", u32(SPOKE), key(usdc)),
      view(dep.lendingController, "get_market_indexes_detailed", xdr.ScVal.scvVec([key(xlm), key(usdc)])),
      view(dep.lendingController, "get_min_borrow_collateral_usd"),
      indexer(),
    ]);
    const prices = idx.value as any[];
    const xp = price(prices.find((p) => p.asset === xlm));
    const up = price(prices.find((p) => p.asset === usdc));
    const xc = config(x.value), uc = config(u.value);
    const blockers = [
      ...(xc.paused || xc.frozen || !xc.collateral ? ["XLM is not accepting new collateral on this spoke."] : []),
      ...(uc.paused || uc.frozen || !uc.borrowable ? ["USDC is not open for borrowing on this spoke."] : []),
      ...(!xp.valid || xp.stale || xp.deviation ? ["XOXNO's XLM price is stale or failed its checks."] : []),
      ...(!up.valid || up.stale || up.deviation ? ["XOXNO's USDC price is stale or failed its checks."] : []),
    ];
    return {
      network: o.network, controller: dep.lendingController, pool: dep.lendingPool, xlm, usdc, xlmConfig: xc, usdcConfig: uc, xlmPrice: xp, usdcPrice: up,
      minCollateralUsdWad: big(min.value), ledger: x.ledger, observedAt: new Date().toISOString(), indexer: api, blockers,
    };
  }

  /** The owner's XOXNO accounts, enumerated from the position NFT on chain (which is also the ownership proof). */
  async function accounts(owner: string): Promise<XoxnoAccount[]> {
    await verify();
    const n = Number((await view(dep.positionNftContract, "balance", new Address(owner).toScVal())).value);
    const ids = await Promise.all(Array.from({ length: Math.min(n, 10) }, (_, i) =>
      view(dep.positionNftContract, "get_owner_token_id", new Address(owner).toScVal(), u32(i)).then((r) => big(r.value))));
    return Promise.all(ids.map(async (id): Promise<XoxnoAccount> => {
      const a = u64(id);
      const [attrs, col, debt, colUsd, ltvUsd, debtUsd, hf, liq] = await Promise.all([
        view(dep.lendingController, "get_account_attributes", a),
        view(dep.lendingController, "get_collateral_amount", a, key(xlm)),
        view(dep.lendingController, "get_borrow_amount", a, key(usdc)),
        view(dep.lendingController, "get_total_collateral_usd", a),
        view(dep.lendingController, "get_ltv_collateral_usd", a),
        view(dep.lendingController, "get_total_borrow_usd", a),
        view(dep.lendingController, "get_health_factor", a),
        view(dep.lendingController, "is_liquidatable", a),
      ]);
      const h = big(hf.value);
      return {
        id: id.toString(), spoke: Number((attrs.value as any).spoke_id), collateralXlm: big(col.value), debtUsdc: big(debt.value),
        collateralUsdWad: big(colUsd.value), ltvCollateralUsdWad: big(ltvUsd.value), debtUsdWad: big(debtUsd.value),
        healthWad: h >= MAX_I128 ? null : h, liquidatable: Boolean(liq.value),
      };
    }));
  }

  async function own(owner: string, accountId: string) {
    const a = (await accounts(owner)).find((x) => x.id === accountId);
    if (!a) throw new XoxnoError("NOT_OWNER", "That XOXNO account is not held by this wallet.");
    if (a.spoke !== SPOKE) throw new XoxnoError("WRONG_SPOKE", "Equora only manages Blue Chip (spoke 1) accounts.");
    return a;
  }

  async function xlmBalance(owner: string) {
    try { return big((await view(xlm, "balance", new Address(owner).toScVal())).value); } catch { return 0n; }
  }

  /**
   * A borrow quote from fresh chain state. Projects collateral, debt, LTV and health for an optional
   * XLM supply plus a USDC borrow, and lists everything that blocks it. Equora's cap (debt ≤ appLtv ×
   * collateral value) is stricter than XOXNO's LTV and wins. `otherDebt` is pilot debt on other chains.
   */
  async function quote(owner: string, q: { borrowUsdc: bigint; supplyXlm?: bigint; accountId?: string | null; otherDebt?: bigint }): Promise<XoxnoQuote> {
    const m = await market();
    const existing = q.accountId ? await own(owner, q.accountId) : null;
    const supply = q.supplyXlm ?? 0n;
    const addCol = (supply * m.xlmPrice.priceWad) / UNIT;
    const colUsd = (existing?.collateralUsdWad ?? 0n) + addCol;
    const ltvUsd = (existing?.ltvCollateralUsdWad ?? 0n) + (addCol * BigInt(m.xlmConfig.ltvBps)) / BPS;
    const liqUsd = ((existing?.collateralUsdWad ?? 0n) + addCol) * BigInt(m.xlmConfig.liquidationBps) / BPS;
    const debtUsd = (existing?.debtUsdWad ?? 0n) + ceilDiv(q.borrowUsdc * m.usdcPrice.priceWad, UNIT);
    const appMaxUsd = (colUsd * o.policy.appLtvBps) / BPS;

    // Smallest XLM supply that makes this borrow fit both Equora's cap and XOXNO's collateral floor.
    const needUsdForCap = ceilDiv(debtUsd * BPS, o.policy.appLtvBps);
    const needUsdForFloor = ceilDiv(m.minCollateralUsdWad * BPS, BigInt(m.xlmConfig.ltvBps));
    const haveUsd = existing?.collateralUsdWad ?? 0n;
    const shortUsd = (needUsdForCap > needUsdForFloor ? needUsdForCap : needUsdForFloor) - haveUsd;
    const xlmNeeded = shortUsd > 0n ? ceilDiv(shortUsd * UNIT, m.xlmPrice.priceWad) : 0n;
    const existingDebtUsd = existing?.debtUsdWad ?? 0n;
    const maxBorrowUsd = appMaxUsd > existingDebtUsd ? appMaxUsd - existingDebtUsd : 0n;
    const maxBorrowUsdc = (maxBorrowUsd * UNIT) / m.usdcPrice.priceWad;

    const wallet = supply > 0n ? await xlmBalance(owner) : 0n;
    const pilotUsed = (q.otherDebt ?? 0n) + (existing?.debtUsdc ?? 0n);
    const blockers = [
      ...m.blockers,
      ...(q.borrowUsdc > 0n && ltvUsd < m.minCollateralUsdWad ? [`XOXNO needs at least $${fmtWad(m.minCollateralUsdWad, 2)} of LTV-weighted collateral before any debt.`] : []),
      ...(q.borrowUsdc > 0n && debtUsd > appMaxUsd ? [`Over Equora's ${Number(o.policy.appLtvBps) / 100}% cap: supply ${fmt7(xlmNeeded)} more XLM or borrow less.`] : []),
      ...(debtUsd > ltvUsd ? ["Over XOXNO's own borrowing limit."] : []),
      ...(supply > 0n && wallet < supply + XLM_FEE_RESERVE ? [`Keep ${fmt7(XLM_FEE_RESERVE)} XLM for fees: your wallet holds ${fmt7(wallet)} XLM.`] : []),
      ...(o.policy.pilotCap !== null && pilotUsed + q.borrowUsdc > o.policy.pilotCap ? [`Over the ${fmt7(o.policy.pilotCap)} USDC pilot cap across all chains.`] : []),
      ...(m.indexer.hubBorrowCapacity !== null && q.borrowUsdc > m.indexer.hubBorrowCapacity ? ["XOXNO reports too little USDC to borrow."] : []),
    ];
    return {
      accountId: existing?.id ?? null, supplyXlm: supply, borrowUsdc: q.borrowUsdc, xlmNeeded, maxBorrowUsdc, blockers, market: m,
      projected: {
        collateralUsdWad: colUsd, debtUsdWad: debtUsd,
        ltvBps: colUsd > 0n ? Number((debtUsd * BPS) / colUsd) : null,
        healthWad: debtUsd > 0n ? (liqUsd * WAD) / debtUsd : null,
        // XLM price at which health reaches 1 (debt held constant): an estimate, not a promise.
        liquidationPriceWad: debtUsd > 0n && colUsd > 0n ? (m.xlmPrice.priceWad * debtUsd * BPS) / (colUsd * BigInt(m.xlmConfig.liquidationBps)) : null,
      },
      expiresAt: Math.floor(Date.now() / 1000) + 120,
    };
  }

  async function prepare(owner: string, built: { xdr: string }) {
    try {
      return await prepareStellarBuiltTx(server as never, built, { network: o.network, invokedContractId: dep.lendingController });
    } catch (e) {
      const mapped = mapSorobanError(String((e as Error).message), { contracts: [dep.lendingController, dep.lendingPool] });
      throw new XoxnoError(mapped ? `XOXNO_${mapped.name}` : "SIMULATION_FAILED", mapped?.message ?? (e as Error).message.split("\n")[0]!.slice(0, 200));
    }
  }
  const opts = async (owner: string) => ({ network: o.network, caller: owner, sourceSequence: (await server.getAccount(owner)).sequenceNumber(), controllerAddress: dep.lendingController });

  return {
    deployment: dep, xlm, usdc, server, market, accounts, quote, verify,

    /** Supply XLM to a new Blue Chip account (none given) or to one the owner already holds. */
    async supplyTx(owner: string, amount: bigint, accountId?: string | null) {
      if (amount <= 0n) throw new XoxnoError("INVALID_AMOUNT", "Supply a positive amount of XLM.");
      if (accountId) await own(owner, accountId);
      const m = await market();
      if (m.blockers.length) throw new XoxnoError("MARKET_BLOCKED", m.blockers[0]!);
      if ((await xlmBalance(owner)) < amount + XLM_FEE_RESERVE) throw new XoxnoError("XLM_RESERVE", `Keep ${fmt7(XLM_FEE_RESERVE)} XLM for fees.`);
      return prepare(owner, buildStellarSupplyTx(await opts(owner), { hubId: HUB, asset: xlm, amount: amount.toString(), spokeId: SPOKE, ...(accountId ? { accountNonce: accountId } : {}) }));
    },
    /** Borrow native USDC to the owner's own wallet, only if a fresh quote passes. */
    async borrowTx(owner: string, accountId: string, amount: bigint, otherDebt = 0n) {
      const q = await quote(owner, { borrowUsdc: amount, accountId, otherDebt });
      if (q.blockers.length) throw new XoxnoError("QUOTE_BLOCKED", q.blockers[0]!);
      return { xdr: await prepare(owner, buildStellarBorrowTx(await opts(owner), { hubId: HUB, asset: usdc, amount: amount.toString(), accountNonce: accountId })), quote: q };
    },
    /** Repay; "full" adds a small buffer for interest accrued before the ledger closes (XOXNO refunds the excess). */
    async repayTx(owner: string, accountId: string, amount: bigint | "full") {
      const a = await own(owner, accountId);
      if (a.debtUsdc === 0n) throw new XoxnoError("NO_DEBT", "This account has no USDC debt.");
      const pay = amount === "full" ? a.debtUsdc + a.debtUsdc / 1000n + 1n : amount;
      return prepare(owner, buildStellarRepayTx(await opts(owner), { hubId: HUB, asset: usdc, amount: pay.toString(), accountNonce: accountId }));
    },
    /** Withdraw XLM. Everything only once the chain shows zero debt; partial amounts are checked by XOXNO's own health rules. */
    async withdrawTx(owner: string, accountId: string, amount: bigint | "all") {
      const a = await own(owner, accountId);
      if (amount === "all" && a.debtUsdc > 0n) throw new XoxnoError("DEBT_OUTSTANDING", "Repay the USDC debt before withdrawing all collateral.");
      return prepare(owner, buildStellarWithdrawTx(await opts(owner), { hubId: HUB, asset: xlm, amount: amount === "all" ? STELLAR_WITHDRAW_ALL : amount.toString(), accountNonce: accountId }));
    },
  };
}
export type Xoxno = ReturnType<typeof createXoxno>;

export const fmt7 = (raw: bigint) => {
  const s = (raw < 0n ? -raw : raw).toString().padStart(8, "0");
  const frac = s.slice(-7).replace(/0+$/, "");
  return `${raw < 0n ? "-" : ""}${s.slice(0, -7)}${frac ? `.${frac}` : ""}`;
};
export const fmtWad = (wad: bigint, dp = 4) => (Number(wad / 10n ** 12n) / 1e6).toFixed(dp);
