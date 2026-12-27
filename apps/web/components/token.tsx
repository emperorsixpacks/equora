/**
 * Token and chain marks. No third-party logos: each token gets a monogram on a colour of its own, so lists
 * scan at a glance (as on Aave and Kamino) without borrowing anyone's brand art. Chain badges match the
 * dots used everywhere else: Base blue, Solana's gradient, Stellar yellow.
 */
export type ChainName = "Base" | "Solana" | "Stellar";

export const CHAIN_FILL: Record<ChainName, string> = {
  Base: "bg-base",
  Solana: "bg-[linear-gradient(135deg,#9945ff,#14f195)]",
  Stellar: "bg-stellar ring-1 ring-ink/50",
};

// The company behind each exposure, so deSPXA and SPYx (both S&P 500) share a colour.
const HUES: Record<string, [string, string]> = {
  "S&P 500": ["#0f2a5f", "#2f6bff"], "Nasdaq-100": ["#2a1468", "#7b5cff"], Apple: ["#1d1d1f", "#6e6e73"],
  NVIDIA: ["#1f4d00", "#76b900"], Tesla: ["#5c0a0a", "#e31937"], Alphabet: ["#174ea6", "#34a853"],
  Robinhood: ["#1c3d00", "#ccff00"], Circle: ["#0b2f6b", "#3d8bff"], Strategy: ["#5a2b00", "#f7931a"], SpaceX: ["#111827", "#94a3b8"],
};

export function TokenIcon({ symbol, exposure, chain, size = 36 }: { symbol: string; exposure: string; chain?: ChainName; size?: number }) {
  const [a, b] = HUES[exposure] ?? ["#0a1633", "#4a5878"];
  const letters = symbol.replace(/^de/, "").replace(/[xc]$/, "").slice(0, 2).toUpperCase();
  return (
    <span className="relative inline-grid shrink-0 place-items-center rounded-full font-display font-semibold text-white"
      style={{ width: size, height: size, fontSize: size * 0.34, background: `linear-gradient(140deg, ${a}, ${b})` }} aria-hidden="true">
      {letters}
      {chain && <span className={`absolute -bottom-0.5 -right-0.5 rounded-full ring-2 ring-surface ${CHAIN_FILL[chain]}`} style={{ width: size * 0.36, height: size * 0.36 }} />}
    </span>
  );
}

export function ChainDot({ chain, className = "size-2" }: { chain: ChainName; className?: string }) {
  return <span aria-hidden="true" className={`inline-block rounded-full ${CHAIN_FILL[chain]} ${className}`} />;
}
