"use client";
import { useEffect, useState } from "react";

const DIGITS = "0123456789";

/** A number whose digits roll into place, like an odometer. Screen readers get the plain text. */
export function Ticker({ value, className = "" }: { value: string | null; className?: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => { if (value !== null) requestAnimationFrame(() => setShown(true)); }, [value]);
  if (value === null) return (
    <span className={`inline-flex ${className}`} role="status">
      <span className="sr-only">Loading</span>
      <span aria-hidden="true" className="skeleton inline-block h-[1.15em] w-[4.5em] rounded-lg" />
    </span>
  );
  const chars = [...value];
  return (
    <span className={`inline-flex ${className}`}>
      <span className="sr-only">{value}</span>
      <span aria-hidden="true" className="inline-flex">
        {chars.map((ch, i) => {
          const d = DIGITS.indexOf(ch);
          // Keyed from the right, so a changing digit keeps its column and rolls.
          const key = chars.length - i;
          if (d < 0) return <span key={`c${key}`}>{ch}</span>;
          return (
            <span key={`d${key}`} className="inline-block h-[1.15em] overflow-hidden leading-[1.15em]">
              <span className="flex flex-col transition-transform duration-[1100ms] ease-[cubic-bezier(0.2,0.9,0.1,1)] motion-reduce:transition-none"
                style={{ transform: `translateY(-${(shown ? d : 0) * 1.15}em)`, transitionDelay: `${(chars.length - i) * 45}ms` }}>
                {[...DIGITS].map((x) => <span key={x} className="h-[1.15em]">{x}</span>)}
              </span>
            </span>
          );
        })}
      </span>
    </span>
  );
}
