/**
 * Real Morpho contracts on a local Base fork. The borrower is a random address funded by
 * impersonating the Morpho core: a test-only fixture, not evidence of live eligibility or liquidity.
 */
import {
  createPublicClient, createTestClient, createWalletClient, http, numberToHex, parseEther, parseEventLogs, parseAbi,
  encodeFunctionData, type Address, type Hex, type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { morphoMarketConfig, morphoRoutes } from "../../config/src/markets";
import { FORK_URL } from "./fork.setup";
import { createMorphoAdapter, erc20Abi, pilotPolicy } from "./morpho";
import type { UnsignedCall } from "./types";

const transport = http(FORK_URL, { timeout: 60_000 });
const client = createPublicClient({ chain: base, transport }) as PublicClient;
const anvil = createTestClient({ chain: base, mode: "anvil", transport });
const wallet = createWalletClient({ chain: base, transport });
const now = async () => Number((await client.getBlock()).timestamp);
const LOAN = 10_000_000n;

/** Each case: a route that may write, and collateral worth roughly 68-74 USDC at the fork block. */
const cases = [
  { symbol: "deSPXA", collateral: 10n ** 17n }, // 0.1 deSPXA
  { symbol: "AAPLc", collateral: 20_000_000n }, // 0.2 AAPLc (8 decimals)
].map(({ symbol, collateral }) => ({ route: morphoRoutes.find((r) => r.collateral.symbol === symbol)!, collateral }));

describe.each(cases)("$route.collateral.symbol", ({ route, collateral: COLLATERAL }) => {
const m = morphoMarketConfig(route);
const adapter = createMorphoAdapter({ client, market: m, now });

let owner: Address;
let snapshot: Hex;

async function send(from: Address, to: Address, data: Hex) {
  const hash = await wallet.sendTransaction({ account: from, to, data });
  const receipt = await client.waitForTransactionReceipt({ hash, pollingInterval: 100 });
  expect(receipt.status).toBe("success");
  return receipt;
}
async function execute(calls: UnsignedCall[]) {
  const receipts = [];
  for (const call of calls) {
    expect(call.from).toBe(owner);
    await adapter.simulate(call);
    receipts.push(await send(call.from, call.to, call.data));
  }
  return receipts;
}
async function give(token: Address, amount: bigint) {
  await anvil.impersonateAccount({ address: m.morpho });
  await anvil.setBalance({ address: m.morpho, value: parseEther("1") });
  await send(m.morpho, token, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [owner, amount] }));
}
const allowance = (token: Address) => client.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, m.morpho] });
/** Replace the oracle with code that returns a constant, or reverts. */
const setOracle = (price: bigint | null) => anvil.setCode({
  address: m.oracle,
  bytecode: price === null ? "0x60006000fd" : `0x7f${numberToHex(price, { size: 32 }).slice(2)}60005260206000f3`,
});

beforeEach(async () => {
  snapshot = await anvil.snapshot();
  owner = privateKeyToAccount(generatePrivateKey()).address;
  await anvil.impersonateAccount({ address: owner });
  await anvil.setBalance({ address: owner, value: parseEther("1") });
  await give(m.collateralToken, COLLATERAL);
});
afterEach(async () => { await anvil.revert({ id: snapshot }); });

const open = async () => {
  await execute(await adapter.prepareSupply(owner, COLLATERAL));
  await execute(await adapter.prepareBorrow(owner, LOAN));
};

describe("lifecycle", () => {
  it("supplies, borrows, repays in part, repays in full and withdraws", async () => {
    await execute(await adapter.prepareSupply(owner, COLLATERAL));
    let p = await adapter.getPosition(owner);
    expect(p).toMatchObject({ collateral: COLLATERAL, collateralBalance: 0n, debt: 0n });
    expect(await allowance(m.collateralToken)).toBe(0n);

    const [borrowed] = await execute(await adapter.prepareBorrow(owner, LOAN));
    const events = parseEventLogs({
      abi: parseAbi(["event Borrow(bytes32 indexed id, address caller, address indexed onBehalf, address indexed receiver, uint256 assets, uint256 shares)"]),
      logs: borrowed!.logs,
    });
    expect(events[0]!.args).toMatchObject({ id: m.marketId, onBehalf: owner, receiver: owner, assets: LOAN });
    p = await adapter.getPosition(owner);
    expect(p.loanBalance).toBe(LOAN);
    expect(p.borrowShares).toBe(events[0]!.args.shares);
    expect(p.debt - LOAN).toBeLessThanOrEqual(1n);
    expect(p.liquidatable).toBe(false);

    await anvil.increaseTime({ seconds: 30 * 86_400 });
    await anvil.mine({ blocks: 1 });
    const accrued = (await adapter.getPosition(owner)).debt;
    expect(accrued).toBeGreaterThan(LOAN);

    await execute(await adapter.prepareRepay(owner, "partial", 4_000_000n));
    p = await adapter.getPosition(owner);
    expect(p.loanBalance).toBe(LOAN - 4_000_000n);
    expect(p.debt).toBeLessThan(accrued - 3_999_000n);

    await expect(adapter.prepareRepay(owner, "full")).rejects.toThrow(/insufficient USDC/);
    await give(m.loanToken, 1_000_000n); // the interest the borrower must bring
    await execute(await adapter.prepareRepay(owner, "full"));
    p = await adapter.getPosition(owner);
    expect(p).toMatchObject({ borrowShares: 0n, debt: 0n });
    expect(await allowance(m.loanToken)).toBe(0n);

    await execute(await adapter.prepareWithdraw(owner, COLLATERAL));
    expect(await adapter.getPosition(owner)).toMatchObject({ collateral: 0n, collateralBalance: COLLATERAL });
  });

  it("can borrow exactly the quoted maximum", async () => {
    await execute(await adapter.prepareSupply(owner, COLLATERAL));
    const { maxBorrow } = await adapter.quoteBorrow(owner, 0n, 1n);
    await execute(await adapter.prepareBorrow(owner, maxBorrow));
    expect((await adapter.getPosition(owner)).ltv!).toBeLessThanOrEqual(pilotPolicy.policyLtv);
  });
});

describe("multi-market", () => {
  it("counts debt on Equora's other routes toward one pilot cap", async () => {
    await execute(await adapter.prepareSupply(owner, COLLATERAL));
    const shared = createMorphoAdapter({ client, market: m, now, otherDebt: async () => 20_000_000n });
    expect((await shared.quoteBorrow(owner, 0n, LOAN)).blockers).toContain("exceeds the pilot loan cap");
    expect((await shared.quoteBorrow(owner, 0n, 1n)).maxBorrow).toBeLessThan(5_000_000n);
  });

  it("reads the share multiplier for B20 tokens only, and values raw units", async () => {
    await execute(await adapter.prepareSupply(owner, COLLATERAL));
    const p = await adapter.getPosition(owner);
    expect(p.collateralDecimals).toBe(route.collateral.decimals);
    if (route.collateral.b20) expect(p.uiMultiplier! >= 10n ** 18n).toBe(true);
    else expect(p.uiMultiplier).toBeNull();
    expect(p.value).toBe((COLLATERAL * p.market.price!) / 10n ** 36n);
  });
});

describe("refusals", () => {
  it("blocks borrowing past the LTV cap, loan cap and liquidity", async () => {
    await execute(await adapter.prepareSupply(owner, COLLATERAL));
    expect((await adapter.quoteBorrow(owner, 0n, 26_000_000n)).blockers).toEqual(
      expect.arrayContaining(["exceeds Equora's LTV cap", "exceeds the pilot loan cap"]));
    expect((await adapter.quoteBorrow(owner, 0n, 10n ** 12n)).blockers).toContain("exceeds available liquidity");
    await expect(adapter.prepareBorrow(owner, 60_000_000n)).rejects.toThrow(/borrow blocked/);
  });

  it("blocks unsafe withdrawals and overspending", async () => {
    await open();
    await expect(adapter.prepareWithdraw(owner, COLLATERAL)).rejects.toThrow(/LTV cap/);
    await expect(adapter.prepareWithdraw(owner, COLLATERAL + 1n)).rejects.toThrow(/more than the supplied/);
    await expect(adapter.prepareSupply(owner, 1n)).rejects.toThrow(/insufficient collateral/);
    await expect(adapter.prepareRepay(owner, "partial", LOAN * 2n)).rejects.toThrow(/use full/);
  });

  it("blocks new risk when the oracle fails but still lets the owner exit", async () => {
    await open();
    await setOracle(null);
    await expect(adapter.prepareBorrow(owner, 1_000_000n)).rejects.toThrow(/oracle unavailable/);
    await expect(adapter.prepareWithdraw(owner, 1n)).rejects.toThrow(/oracle unavailable/);
    await give(m.loanToken, 100_000n);
    await execute(await adapter.prepareRepay(owner, "full"));
    await execute(await adapter.prepareWithdraw(owner, COLLATERAL));
  });

  it("reports a liquidatable position after a price crash", async () => {
    await open();
    await setOracle((await adapter.getMarket()).price! / 10n);
    expect((await adapter.getPosition(owner)).liquidatable).toBe(true);
    await expect(adapter.prepareBorrow(owner, 1n)).rejects.toThrow(/liquidation LTV/);
  });

  it("blocks borrowing on a stale snapshot", async () => {
    await execute(await adapter.prepareSupply(owner, COLLATERAL));
    const late = createMorphoAdapter({ client, market: m, now: async () => (await now()) + 3600 });
    await expect(late.prepareBorrow(owner, LOAN)).rejects.toThrow(/stale/);
  });

  it("rejects expired calls, lost allowances and the wrong sender", async () => {
    const [approve, supply] = await adapter.prepareSupply(owner, COLLATERAL);
    await expect(adapter.simulate(supply!)).rejects.toThrow(); // not yet approved
    await expect(adapter.simulate({ ...approve!, expiresAt: 0 })).rejects.toThrow(/expired/);
    await expect(adapter.simulate({ ...approve!, chainId: 84532 })).rejects.toThrow(/wrong chain/);
    await execute([approve!]);
    await expect(adapter.simulate({ ...supply!, from: m.oracle })).rejects.toThrow();
  });

  it("rejects a manifest that does not match its market id", () => {
    expect(() => createMorphoAdapter({ client, market: { ...m, oracle: m.irm } })).toThrow(/does not match/);
  });

  it("rejects the wrong chain", async () => {
    const other = createMorphoAdapter({ client, market: { ...m, chainId: 1 } });
    await expect(other.getMarket()).rejects.toThrow(/wrong chain/);
  });
});
});
