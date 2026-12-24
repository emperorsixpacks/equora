"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";

/** Fades and lifts its content in the first time it scrolls into view. Content shows at once with reduced motion. */
export function Reveal({ children, delay = 0, className = "", as: Tag = "div" }: { children: ReactNode; delay?: number; className?: string; as?: "div" | "li" | "section" }) {
  const ref = useRef<HTMLElement>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { setShown(true); io.disconnect(); } }, { rootMargin: "0px 0px -8% 0px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    // @ts-expect-error -- one ref type for the few tags allowed
    <Tag ref={ref} className={`reveal ${shown ? "in" : ""} ${className}`} style={{ "--reveal-delay": `${delay}s` } as React.CSSProperties}>
      {children}
    </Tag>
  );
}
