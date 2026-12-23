/** Read-only check of the candidate Morpho market at one pinned block. Signs nothing. */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { writeFileSync } from "node:fs";
import { Market, MarketParams, getChainAddresses } from "@morpho-org/blue-sdk";
import { createPublicClient, encodeAbiParameters, formatUnits, http, keccak256, parseAbi, getAddress } from "viem";
import { base } from "viem/chains";
import { baseMarket as m } from "../packages/config/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000); // slow links exceed Node's 250ms default

const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL, { retryCount: 5, retryDelay: 1000 }) });
const morpho = parseAbi([
  "function idToMarketParams(bytes32) view returns (address,address,address,address,uint256)",
  "function market(bytes32) view returns (uint128,uint128,uint128,uint128,uint128,uint128)",
]);
const erc20 = parseAbi([
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
  "function hook() view returns (address)",
  "function checkTransferRestriction(address,address,uint256) view returns (bool)",
]);

const failures: string[] = [];
const check = (ok: boolean, label: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures.push(label);
};

check((await client.getChainId()) === m.chainId, "RPC is Base mainnet");
const block = await client.getBlock();
const at = { blockNumber: block.number };
const age = Math.floor(Date.now() / 1000) - Number(block.timestamp);
check(age < 120, `block ${block.number} is fresh (${age}s old)`);
check(getAddress(getChainAddresses(m.chainId).blue) === getAddress(m.morpho), "core matches Morpho SDK deployment");
check(!!(await client.getCode({ address: m.morpho, ...at })), "core has code");

const [loanToken, collateralToken, oracle, irm, lltv] = await client.readContract({ address: m.morpho, abi: morpho, functionName: "idToMarketParams", args: [m.marketId], ...at });
const id = keccak256(encodeAbiParameters(
  [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }],
  [loanToken, collateralToken, oracle, irm, lltv],
));
check(id === m.marketId, "market id reconstructs from onchain parameters");
for (const [label, got, want] of [["loan token", loanToken, m.loanToken], ["collateral", collateralToken, m.collateralToken], ["oracle", oracle, m.oracle], ["irm", irm, m.irm]] as const)
  check(getAddress(got) === getAddress(want), `${label} ${got}`);
check(lltv === m.lltv, `LLTV ${formatUnits(lltv, 16)}%`);

const read = <F extends "symbol" | "name" | "decimals" | "hook">(address: `0x${string}`, functionName: F) =>
  client.readContract({ address, abi: erc20, functionName, ...at });
const [symbol, name, decimals, loanSymbol, loanDecimals, hook] = [
  await read(collateralToken, "symbol"), await read(collateralToken, "name"), await read(collateralToken, "decimals"),
  await read(loanToken, "symbol"), await read(loanToken, "decimals"), await read(collateralToken, "hook"),
];
check(symbol === "deSPXA", `collateral is ${symbol} "${name}" (${decimals} decimals)`);
check(loanSymbol === "USDC" && loanDecimals === 6, `loan asset is ${loanSymbol} (${loanDecimals} decimals)`);

const price = await client.readContract({ address: oracle, abi: parseAbi(["function price() view returns (uint256)"]), functionName: "price", ...at });
check(price > 0n, "oracle returns a price");
const [totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee] =
  await client.readContract({ address: m.morpho, abi: morpho, functionName: "market", args: [m.marketId], ...at });
const rateAtTarget = await client.readContract({ address: irm, abi: parseAbi(["function rateAtTarget(bytes32) view returns (int256)"]), functionName: "rateAtTarget", args: [m.marketId], ...at });
const market = new Market({
  params: new MarketParams({ loanToken, collateralToken, oracle, irm, lltv }),
  totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee, price, rateAtTarget,
}).accrueInterest(block.timestamp);

const oneShare = 10n ** BigInt(decimals);
const usd = (x: bigint) => formatUnits(x, loanDecimals);
const unit = market.getCollateralValue(oneShare)!;
const apy = market.getBorrowApy(block.timestamp);
console.log(`
price per ${symbol}:   ${usd(unit)} USDC
supplied:           ${usd(market.totalSupplyAssets)} USDC
borrowed:           ${usd(market.totalBorrowAssets)} USDC
borrowable now:     ${usd(market.liquidity)} USDC
borrow APY:         ${(Number(apy) * 100).toFixed(2)}% (variable)`);

// Pilot wallet is optional: balance and freeze check only, never a signature.
let pilot: Record<string, string | boolean> | null = null;
const owner = process.env.PILOT_BASE_ADDRESS as `0x${string}` | undefined;
if (owner) {
  const balance = await client.readContract({ address: collateralToken, abi: erc20, functionName: "balanceOf", args: [owner], ...at });
  const transferable = await client.readContract({ address: collateralToken, abi: erc20, functionName: "checkTransferRestriction", args: [owner, m.morpho, balance], ...at });
  pilot = { owner, collateral: balance.toString(), transferableToMorpho: transferable };
  check(balance > 0n, `pilot wallet holds ${formatUnits(balance, decimals)} ${symbol}`);
  check(transferable, "pilot wallet may transfer collateral to Morpho");
} else console.log("\nPILOT_BASE_ADDRESS not set: pilot eligibility NOT checked.");

writeFileSync("evidence/mainnet-market.json", JSON.stringify({
  observedAt: new Date().toISOString(), chainId: m.chainId, block: block.number, blockTimestamp: block.timestamp,
  morpho: m.morpho, marketId: m.marketId, params: { loanToken, collateralToken, oracle, irm, lltv },
  collateral: { symbol, name, decimals, hook }, price, borrowApy: apy,
  totals: { supplyAssets: market.totalSupplyAssets, borrowAssets: market.totalBorrowAssets, liquidity: market.liquidity },
  pilot, failures,
}, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2) + "\n");
console.log(failures.length ? `\n${failures.length} check(s) failed` : "\nAll checks passed. Snapshot: evidence/mainnet-market.json");
process.exit(failures.length ? 1 : 0);
