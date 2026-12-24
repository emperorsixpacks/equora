import { formatUnits } from "viem";

const n = (v: number, digits = 2) => v.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
export const usdc = (v: bigint | string) => `${n(Number(formatUnits(BigInt(v), 6)))} USDC`;
export const despxa = (v: bigint | string) => `${Number(formatUnits(BigInt(v), 18)).toLocaleString("en-US", { maximumFractionDigits: 6 })} deSPXA`;
/** WAD fraction (1e18 = 100%) as a percentage. */
export const pct = (wad: bigint | string, digits = 1) => `${n(Number(formatUnits(BigInt(wad), 16)), digits)}%`;
export const bps = (v: bigint, digits = 1) => `${n(Number(v) / 100, digits)}%`;
/** Basis points as a whole percentage, rounded down so room to fall is never overstated. */
export const roomPct = (v: bigint) => `${v / 100n}%`;
