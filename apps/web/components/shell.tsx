"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { PageTransition } from "./page";
import { ChainDot, type ChainName } from "./token";
import { WalletsButton } from "./wallets";

export function Mark({ className = "", dark = false }: { className?: string; dark?: boolean }) {
  return (
    <Link href="/" className={`inline-flex items-center gap-2 font-display text-xl font-semibold tracking-tight ${className}`}>
      <svg viewBox="0 0 24 24" className={`size-6 ${dark ? "text-[#7fa6ff]" : "text-action"}`} aria-hidden="true"><path d="M12 1.5 14.6 9.4 22.5 12l-7.9 2.6L12 22.5l-2.6-7.9L1.5 12l7.9-2.6Z" fill="currentColor" /></svg>
      Equora
    </Link>
  );
}

const ITEMS: [string, string, ChainName | null][] = [
  ["/markets", "Markets", null], ["/dashboard", "Base", "Base"], ["/solana", "Solana", "Solana"], ["/accounts", "Accounts", "Stellar"], ["/transfers", "Transfers", null],
];

/** Floating pill navigation shared by every page. `dark` sits over the landing page's night hero. */
export function Nav({ dark = false }: { dark?: boolean }) {
  const path = usePathname();
  return (
    <div className="sticky top-3 z-30 mx-auto max-w-6xl px-4" style={{ viewTransitionName: "site-nav" }}>
      <header className={`flex flex-wrap items-center gap-x-6 gap-y-2 rounded-full border py-2 pl-5 pr-2 backdrop-blur ${dark
        ? "border-white/10 bg-[#0b1430]/70 text-white"
        : "border-line/80 bg-surface/85 shadow-[0_8px_30px_-12px_rgb(14_26_43/0.18)]"}`}>
        <Mark dark={dark} />
        <nav className="order-last flex w-full gap-1 overflow-x-auto sm:order-none sm:w-auto" aria-label="Main">
          {ITEMS.map(([href, label, chain]) => {
            const on = path === href;
            return (
              <Link key={href} href={href} aria-current={on ? "page" : undefined}
                className={`inline-flex items-center gap-2 whitespace-nowrap rounded-full px-3 py-2 text-sm sm:px-4 font-semibold transition-colors ${dark
                  ? "text-white/70 hover:text-white"
                  : on ? "bg-ground text-ink" : "text-muted hover:text-ink"}`}>
                {chain && <ChainDot chain={chain} className={`size-1.5 ${chain === "Stellar" && dark ? "!bg-white" : ""}`} />}{label}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex items-center gap-2 text-sm"><WalletsButton dark={dark} /></div>
      </header>
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <Nav />
      <PageTransition><main className="mx-auto max-w-6xl px-5 pb-16 pt-8">{children}</main></PageTransition>
    </>
  );
}
