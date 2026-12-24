/** The product as one picture: collateral stays on Base or Solana, USDC goes to Stellar and comes back. */
const BASE = [120, 118] as const;
const SOLANA = [120, 268] as const;
const STELLAR = [480, 192] as const;
// Out along the outer arcs, back along the inner ones. `paint` is the gradient of the chain the path starts or ends on.
const PATHS = [
  { d: `M ${BASE} C 220 0, 420 40, ${STELLAR}`, delay: 1.8, paint: "url(#orbit-base)" },
  { d: `M ${STELLAR} C 380 192, 220 150, ${BASE}`, delay: 5.8, paint: "url(#orbit-base)" },
  { d: `M ${SOLANA} C 220 230, 380 192, ${STELLAR}`, delay: 3.8, paint: "url(#orbit-sol)" },
  { d: `M ${STELLAR} C 420 350, 220 380, ${SOLANA}`, delay: 7.8, paint: "url(#orbit-sol)" },
];
// Fixed positions, so server and client render the same sky.
const STARS = [[40, 40], [92, 200], [168, 196], [250, 22], [300, 352], [352, 128], [430, 30], [560, 92], [540, 330], [210, 250], [390, 286], [20, 360], [585, 210], [300, 70]];

export function Orbit({ base, solana, stellar, linked }: { base: boolean; solana: boolean; stellar: boolean; linked: boolean }) {
  return (
    <svg viewBox="0 0 600 395" className="w-full overflow-visible" role="img"
      aria-label="Your collateral stays locked on Base or Solana. Borrowed USDC travels to Stellar to be spent, and comes back to repay the loan.">
      <defs>
        <linearGradient id="orbit-base" gradientUnits="userSpaceOnUse" x1={BASE[0]} y1={BASE[1]} x2={STELLAR[0]} y2={STELLAR[1]}>
          <stop offset="0" stopColor="#3d7bff" /><stop offset="1" stopColor="#ffffff" />
        </linearGradient>
        <linearGradient id="orbit-sol" gradientUnits="userSpaceOnUse" x1={SOLANA[0]} y1={SOLANA[1]} x2={STELLAR[0]} y2={STELLAR[1]}>
          <stop offset="0" stopColor="#9945ff" /><stop offset="0.55" stopColor="#14f195" /><stop offset="1" stopColor="#ffffff" />
        </linearGradient>
        <linearGradient id="orbit-fill-base" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#5b8cff" /><stop offset="1" stopColor="#0040d6" /></linearGradient>
        <linearGradient id="orbit-fill-sol" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#9945ff" /><stop offset="1" stopColor="#14c787" /></linearGradient>
        <radialGradient id="orbit-glow"><stop offset="0" stopColor="#fff" stopOpacity="0.55" /><stop offset="1" stopColor="#fff" stopOpacity="0" /></radialGradient>
        <filter id="orbit-blur" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="8" /></filter>
      </defs>

      {STARS.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={i % 3 ? 1.2 : 1.8} className="twinkle fill-white/70" style={{ animationDelay: `${(i * 0.37) % 4}s` }} />)}

      {/* Faint rails, then a current flowing along them. */}
      {PATHS.map(({ d, paint }) => (
        <path key={`rail-${d}`} d={d} pathLength={100} fill="none" strokeWidth={2} stroke={paint}
          className={`loop-track transition-opacity duration-700 ${linked ? "opacity-70" : "opacity-30"}`} />
      ))}
      {PATHS.map(({ d, paint }, i) => (
        <path key={`flow-${d}`} d={d} pathLength={100} fill="none" strokeWidth={2.5} stroke={paint} strokeLinecap="round"
          className="orbit-flow" style={{ animationDelay: `${i * -0.7}s` }} />
      ))}

      {PATHS.map(({ d, delay }) => (
        <g key={`coin-${d}`} className="loop-coin" style={{ offsetPath: `path("${d}")`, animationDelay: `${delay}s` }}>
          <circle r={20} fill="url(#orbit-glow)" />
          <circle r={10} fill="#fff" />
          <text y={4.5} textAnchor="middle" fill="#0052ff" className="font-display text-[12px] font-bold">$</text>
        </g>
      ))}

      <Body at={BASE} on={base} delay={0.9} name="Base" note="Morpho collateral" fill="url(#orbit-fill-base)" glow="#2f6bff">
        <path d="M -8 -3 v -6 a 8 8 0 0 1 16 0 v 6" fill="none" stroke="currentColor" strokeWidth={3.5} />
        <rect x={-12} y={-4} width={24} height={18} rx={4} fill="currentColor" />
      </Body>
      <Body at={SOLANA} on={solana} delay={1.0} name="Solana" note="Kamino collateral" fill="url(#orbit-fill-sol)" glow="#9945ff">
        <path d="M -12 -9 h 20 l 4 -4 h -20 z M -12 2 h 20 l 4 -4 h -20 z M -12 13 h 20 l 4 -4 h -20 z" fill="currentColor" />
      </Body>
      <Body at={STELLAR} on={stellar} delay={1.1} name="Stellar" note="where you spend" fill="#ffffff" glow="#a6c4ff" ink big>
        <path d="M 0 -18 L 4.6 -4.6 L 18 0 L 4.6 4.6 L 0 18 L -4.6 4.6 L -18 0 L -4.6 -4.6 Z" fill="currentColor" />
      </Body>

      <g className="fill-white/55 text-[13px]" textAnchor="middle">
        <text x={340} y={30}>borrowed USDC goes out</text>
        <text x={340} y={386}>and comes back to repay</text>
      </g>
    </svg>
  );
}

function Body({ at: [x, y], on, delay, name, note, fill, glow, ink = false, big = false, children }: {
  at: readonly [number, number]; on: boolean; delay: number; name: string; note: string; fill: string; glow: string; ink?: boolean; big?: boolean; children: React.ReactNode;
}) {
  const r = big ? 44 : 38;
  // Labels go where no path runs: above the top body, below the others.
  const ly = y < 150 ? y - r - 32 : y + r + 38;
  return (
    <g>
      <circle cx={x} cy={y} r={r + 6} fill={glow} filter="url(#orbit-blur)" className="orbit-breathe" style={{ animationDelay: `${delay}s` }} />
      {(on || big) && <circle cx={x} cy={y} r={r} fill="none" strokeWidth={1.5} stroke={glow} className="loop-halo" />}
      {big && <circle cx={x} cy={y} r={r} fill="none" strokeWidth={1.5} stroke={glow} className="loop-halo" style={{ animationDelay: "1.4s" }} />}
      {/* A dashed ring turning slowly around each body. */}
      <circle cx={x} cy={y} r={r + 12} fill="none" stroke="#fff" strokeOpacity={on ? 0.5 : 0.22} strokeWidth={1} strokeDasharray="2 7"
        className="orbit-spin" style={{ animationDuration: big ? "26s" : "18s" }} />
      <g className="loop-body" style={{ animationDelay: `${delay}s` }}>
        <circle cx={x} cy={y} r={r} fill={fill} stroke="#fff" strokeOpacity={on ? 0.9 : 0.25} strokeWidth={on ? 2.5 : 1.5} />
        <g transform={`translate(${x} ${y})`} className={ink ? "text-[#0a1633]" : "text-white"}>{children}</g>
      </g>
      <text x={x} y={ly} textAnchor="middle" className="fill-white font-display text-[19px] font-semibold">{name}</text>
      <text x={x} y={ly + 18} textAnchor="middle" className={`text-[13px] ${on ? "fill-[#a6f4cd]" : "fill-white/55"}`}>{on ? "connected" : note}</text>
    </g>
  );
}
