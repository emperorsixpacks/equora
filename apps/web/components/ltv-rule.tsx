/** Where the loan stands between nothing borrowed and Morpho's liquidation line. */
export function LtvRule({ ltv, projected, cap, lltv }: { ltv: number; projected: number | null; cap: number; lltv: number }) {
  const scale = 100;
  const at = (v: number) => `${Math.min(Math.max(v, 0), scale)}%`;
  const tone = ltv >= lltv ? "bg-danger" : ltv > cap ? "bg-caution" : "bg-ink";
  return (
    <figure aria-label={`Loan to value ${ltv.toFixed(1)}%. Equora caps borrowing at ${cap}%. Liquidation at ${lltv}%.`}>
      <div className="relative h-14 border border-line bg-surface">
        <div className="absolute inset-y-0 right-0 bg-danger/15" style={{ left: at(lltv) }} />
        <div className="absolute inset-y-0 bg-caution/10" style={{ left: at(cap), right: at(scale - lltv) }} />
        {projected !== null && projected > ltv && (
          <div className="absolute inset-y-3 bg-action/30" style={{ left: at(ltv), width: at(projected - ltv) }} />
        )}
        <div className={`absolute inset-y-3 left-0 transition-[width] duration-500 motion-reduce:transition-none ${tone}`} style={{ width: at(ltv) }} />
        <div className="absolute -inset-y-2 w-0.5 bg-caution" style={{ left: at(cap) }} />
        <div className="absolute -inset-y-2 w-0.5 bg-danger" style={{ left: at(lltv) }} />
      </div>
      <figcaption className="relative mt-3 h-10 text-sm text-muted">
        <span className="absolute left-0">0%</span>
        <span className="absolute -translate-x-1/2 text-center text-caution" style={{ left: at(cap) }}>{cap}% Equora cap</span>
        <span className="absolute -translate-x-1/2 text-center text-danger" style={{ left: at(lltv) }}>{lltv}% liquidation</span>
      </figcaption>
    </figure>
  );
}
