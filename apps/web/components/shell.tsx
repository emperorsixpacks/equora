"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { WalletsButton } from "./wallets";

export function Mark({ className = "" }: { className?: string }) {
  return (
    <Link href="/" className={`inline-flex items-center gap-2 font-display text-xl font-semibold tracking-tight ${className}`}>
      <svg viewBox="0 0 24 24" className="size-6 text-action" aria-hidden="true"><path d="M12 1.5 14.6 9.4 22.5 12l-7.9 2.6L12 22.5l-2.6-7.9L1.5 12l7.9-2.6Z" fill="currentColor" /></svg>
      Equora
    </Link>
  );
}

/** Floating pill navigation shared by every page. */
export function Nav({ links = true }: { links?: boolean }) {
  const path = usePathname();
  const items = [["/dashboard", "Loan"], ["/transfers", "Transfers"]] as const;
  return (
    <div className="sticky top-3 z-30 mx-auto max-w-6xl px-4">
      <header className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-full border border-line/80 bg-surface/85 py-2 pl-5 pr-2 shadow-[0_8px_30px_-12px_rgb(14_26_43/0.18)] backdrop-blur">
        <Mark />
        {links && (
          <nav className="flex gap-1">
            {items.map(([href, label]) => (
              <Link key={href} href={href} aria-current={path === href ? "page" : undefined}
                className={`rounded-full px-4 py-2 text-sm font-semibold transition-colors ${path === href ? "bg-ground text-ink" : "text-muted hover:text-ink"}`}>{label}</Link>
            ))}
          </nav>
        )}
        {!links && (
          <nav className="flex gap-1 text-sm font-semibold text-muted">
            <a className="rounded-full px-4 py-2 hover:text-ink" href="#how">How it works</a>
            <Link className="rounded-full px-4 py-2 hover:text-ink" href="/dashboard">Dashboard</Link>
          </nav>
        )}
        {links && <div className="ml-auto flex items-center gap-2 text-sm"><WalletsButton /></div>}
      </header>
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <>
      <Nav />
      <main className="mx-auto max-w-6xl px-5 pb-16 pt-8">{children}</main>
    </>
  );
}
