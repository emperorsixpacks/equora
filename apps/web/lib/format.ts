import { formatUnits } from "viem";

const n = (v: number, digits = 2) => v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const usdc = (v: bigint | string) => `${n(Number(formatUnits(BigInt(v), 6)))} USDC`;
/** A collateral amount in its own token, from raw units. */
export const tokens = (v: bigint | string, decimals: number, symbol: string) =>
  `${Number(formatUnits(BigInt(v), decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${symbol}`;
export const despxa = (v: bigint | string) => tokens(v, 18, "deSPXA");
/** B20 share count shown to people: raw x uiMultiplier. Never used for value or settlement. */
export const sharesShown = (raw: bigint | string, decimals: number, uiMultiplier: string | null) =>
  uiMultiplier ? Number(formatUnits((BigInt(raw) * BigInt(uiMultiplier)) / 10n ** 18n, decimals)).toLocaleString("en-US", { maximumFractionDigits: 4 }) : null;
/** WAD fraction (1e18 = 100%) as a percentage. */
export const pct = (wad: bigint | string, digits = 1) => `${n(Number(formatUnits(BigInt(wad), 16)), digits)}%`;
export const bps = (v: bigint, digits = 1) => `${n(Number(v) / 100, digits)}%`;
/** Basis points as a whole percentage, rounded down so room to fall is never overstated. */
export const roomPct = (v: bigint) => `${v / 100n}%`;
