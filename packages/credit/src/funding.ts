/**
 * Shortfall funding: how much more USDC a credit account needs for one payment, and how each funding
 * route compares. Pure arithmetic and ranking; the reads that feed it live in the app. Nothing here
 * borrows, signs or reserves anything. A proposal is a comparison for the owner, never a loan.
 */
const STELLAR_DECIMALS = 7n;
const CCTP_DECIMALS = 6n;
const SCALE = 10n ** (STELLAR_DECIMALS - CCTP_DECIMALS);

/** Payment codes that mean "every rule passes, the account just holds too little". */
export const SHORTFALL_CODES = new Set(["INSUFFICIENT_FUNDS", "PROTECTED_BALANCE"]);

/** Net USDC (7 decimals) the account must receive so this payment fits above the protected floor. */
export function shortfall(amount: bigint, balance: bigint, floor: bigint): bigint {
  const spendable = balance > floor ? balance - floor : 0n;
  return amount > spendable ? amount - spendable : 0n;
}

/** Stellar units (7 dp) to CCTP units (6 dp), rounded up so the account never receives less. */
export function toCctp(raw7: bigint): { raw6: bigint; excess7: bigint } {
  const raw6 = (raw7 + SCALE - 1n) / SCALE;
  return { raw6, excess7: raw6 * SCALE - raw7 };
}
export const fromCctp = (raw6: bigint) => raw6 * SCALE;

/**
 * The smallest gross burn that still delivers `net` after the bridge fee. `fee` is the fee ceiling for
 * a given gross amount (monotonic). Bounded so a bad fee source cannot loop forever.
 */
export async function grossForNet(net: bigint, fee: (gross: bigint) => Promise<bigint>): Promise<{ gross: bigint; fee: bigint }> {
  let gross = net + (await fee(net));
  for (let i = 0; i < 20; i++) {
    const f = await fee(gross);
    if (gross - f >= net) return { gross, fee: f };
    gross = net + f;
  }
  throw new Error("the bridge fee did not settle");
}

export type Settlement = "WALLET" | "NATIVE_STELLAR" | "CCTP";
export interface FundingRoute {
  id: string;
  label: string;
  settlement: Settlement;
  network: string;
  /** Raw 7-decimal USDC that reaches the credit account. */
  netToAccount: bigint;
  /** What the owner borrows or moves at the source, in the source token's units, as a decimal string. */
  gross: string | null;
  fees: string;
  /** Variable borrow APY as a fraction; null when nothing is borrowed. */
  borrowApy: number | null;
  /** Interest for 30 days at today's variable rate, USDC decimal; an estimate. */
  interest30d: string | null;
  steps: string[];
  risks: string[];
  /** Why this route cannot be used now. Empty means the owner can act on it. */
  blockers: string[];
  /** Whether Equora can carry it out in-app today (otherwise it is a read-only comparison). */
  inApp: boolean;
  source: string;
  observedAt: string;
  /** The owner's own USDC on another chain, bridged with CCTP: cash, not a loan. */
  debtFree?: boolean;
}

const ORDER: Record<Settlement, number> = { WALLET: 0, NATIVE_STELLAR: 1, CCTP: 2 };
const cost = (r: FundingRoute) => Number(r.fees) + Number(r.interest30d ?? 0);

/** Usable first; then the owner's own funds, then native Stellar over bridged; then lowest estimated cost. */
export function rank(routes: FundingRoute[]): FundingRoute[] {
  return [...routes].sort((a, b) =>
    Number(a.blockers.length > 0) - Number(b.blockers.length > 0) || ORDER[a.settlement] - ORDER[b.settlement] || cost(a) - cost(b));
}

export const interest30d = (principal: number, apy: number) => (principal * apy * 30) / 365;
