/** The product as one picture: collateral stays on Base, USDC goes to Stellar and comes back. */
const OUT = "M 120 190 C 200 40, 400 40, 480 190";
const BACK = "M 480 190 C 400 340, 200 340, 120 190";
// Fixed positions, so server and client render the same sky.
const STARS = [[40, 40], [92, 300], [168, 96], [250, 22], [300, 352], [352, 128], [430, 30], [560, 92], [540, 330], [210, 250], [390, 256], [20, 210]];

export function Orbit({ base, stellar, linked }: { base: boolean; stellar: boolean; linked: boolean }) {
  return (
    <svg viewBox="0 0 600 380" className="w-full" role="img"
      aria-label="Your collateral stays locked on Base. Borrowed USDC travels to Stellar to be spent, and comes back to repay the loan.">
      {STARS.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={i % 3 ? 1.2 : 1.8} className="twinkle fill-hero-muted" style={{ animationDelay: `${(i * 0.37) % 4}s` }} />)}
      {[OUT, BACK].map((d) => (
        <path key={d} d={d} pathLength={100} fill="none" strokeWidth={2} strokeDasharray={linked ? undefined : "100"}
          className={`loop-track transition-colors duration-700 ${linked ? "stroke-hero-accent" : "stroke-hero-muted/40"}`} />
      ))}
      {[OUT, BACK].map((d, i) => (
        <g key={d} className={`loop-coin ${i ? "loop-coin-back" : ""}`} style={{ offsetPath: `path("${d}")` }}>
          <circle r={11} className="fill-hero-accent" />
          <text y={4.5} textAnchor="middle" className="fill-hero font-display text-[13px] font-bold">$</text>
        </g>
      ))}

      <Body x={120} on={base} delay={0.9} name="Base" note="collateral stays here">
        <path d="M -9 -3 v -7 a 9 9 0 0 1 18 0 v 7" fill="none" stroke="currentColor" strokeWidth={4} />
        <rect x={-14} y={-4} width={28} height={21} rx={4} fill="currentColor" />
      </Body>
      <Body x={480} on={stellar} delay={1.1} name="Stellar" note="where you spend">
        <path d="M 0 -17 L 4.5 -5 L 17 -5 L 7 3 L 11 16 L 0 8 L -11 16 L -7 3 L -17 -5 L -4.5 -5 Z" fill="currentColor" />
      </Body>
      <g className="fill-hero-muted text-[14px]" textAnchor="middle">
        <text x={300} y={58}>borrowed USDC goes out</text>
        <text x={300} y={334}>and comes back to repay</text>
      </g>
    </svg>
  );
}

function Body({ x, on, delay, name, note, children }: { x: number; on: boolean; delay: number; name: string; note: string; children: React.ReactNode }) {
  return (
    <g>
      {on && <circle cx={x} cy={190} r={46} fill="none" strokeWidth={2} className="loop-halo stroke-hero-accent" />}
      <g className="loop-body" style={{ animationDelay: `${delay}s` }}>
        <circle cx={x} cy={190} r={46} strokeWidth={2} className={`transition-colors duration-500 ${on ? "fill-hero-accent stroke-hero-accent" : "fill-hero-2 stroke-hero-muted/50"}`} />
        <g transform={`translate(${x} 190)`} className={`transition-colors duration-500 ${on ? "text-hero" : "text-hero-muted"}`}>{children}</g>
      </g>
      <text x={x} y={262} textAnchor="middle" className="fill-white font-display text-[20px] font-semibold">{name}</text>
      <text x={x} y={282} textAnchor="middle" className="fill-hero-muted text-[13px]">{on ? "connected" : note}</text>
    </g>
  );
}
