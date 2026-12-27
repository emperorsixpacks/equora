"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { LogoMark } from "./logo";
import { PageTransition } from "./page";
import { WalletsButton } from "./wallets";

/** The logo lockup, linking home. `dark` for ink backgrounds (the nav); otherwise the mark sits on its own tile. */
export function Mark({ className = "", dark = false }: { className?: string; dark?: boolean }) {
  return (
    <Link href="/" className={`inline-flex items-center gap-2.5 text-xl font-black tracking-tight wide ${dark ? "text-white" : "text-ink"} ${className}`} aria-label="Equora, home">
      <LogoMark variant={dark ? "glyph" : "tile"} className="size-7" />
      Equora
    </Link>
  );
}

/** Each section owns a colour: where the money is, or what the page is for. */
export type Tone = "stellar" | "base" | "solana" | "ink";
const TONE: Record<Tone, { band: string; tab: string; dark: boolean }> = {
  stellar: { band: "bg-stellar text-ink", tab: "bg-stellar text-ink", dark: false },
  base: { band: "bg-base text-white", tab: "bg-base text-white", dark: true },
  solana: { band: "bg-solana text-white", tab: "bg-solana text-white", dark: true },
  ink: { band: "bg-ink text-white", tab: "bg-white text-ink", dark: true },
};

const ITEMS: { href: string; label: string; tone: Tone }[] = [
  { href: "/accounts", label: "Accounts", tone: "stellar" },
  { href: "/markets", label: "Markets", tone: "ink" },
  { href: "/dashboard", label: "Base", tone: "base" },
  { href: "/solana", label: "Solana", tone: "solana" },
  { href: "/transfers", label: "Transfers", tone: "ink" },
];

/** A solid ink bar on every page. The current page's tab takes that page's colour. */
export function Nav({ dark: _dark = false }: { dark?: boolean }) {
  const path = usePathname();
  return (
    <div className="sticky top-0 z-30 bg-ink text-white" style={{ viewTransitionName: "site-nav" }}>
      <header className="band-dark mx-auto flex max-w-7xl flex-wrap items-center gap-x-8 gap-y-2 px-5 py-3">
        <Mark dark />
        <nav className="order-last -mx-1 flex w-full gap-1 overflow-x-auto lg:order-none lg:w-auto" aria-label="Main">
          {ITEMS.map(({ href, label, tone }) => {
            const on = path === href;
            return (
              <Link key={href} href={href} aria-current={on ? "page" : undefined}
                className={`whitespace-nowrap rounded-lg px-3.5 py-2 text-sm font-bold transition-colors [font-stretch:108%] ${on ? TONE[tone].tab : "text-white/70 hover:bg-white/10 hover:text-white"}`}>
                {label}
              </Link>
            );
          })}
        </nav>
        <div className="ml-auto flex items-center gap-2 text-sm"><WalletsButton dark /></div>
      </header>
    </div>
  );
}

/**
 * The full-bleed colour band that opens a page: what the page is, in wide type, and its key figures.
 * `rule` adds the three chain colours along the bottom, for pages about moving between chains.
 */
export function Band({ tone, title, lede, children, rule = false, inset = false, kicker, aside, id }: {
  tone: Tone; title: ReactNode; lede?: ReactNode; children?: ReactNode; rule?: boolean;
  /** Rendered inside a page's main column: bleeds out to the window edges. */
  inset?: boolean;
  /** A small line above the title, such as the market or network. */
  kicker?: ReactNode;
  /** Shown beside the title on wide screens. */
  aside?: ReactNode;
  id?: string;
}) {
  const t = TONE[tone];
  return (
    <section className={`${t.band} ${t.dark ? "band-dark" : ""} relative ${inset ? "-mt-10 mb-10 ml-[calc(50%-50vw)] w-screen" : ""}`}>
      <div className="mx-auto max-w-7xl px-5 pb-10 pt-12 sm:pb-12 sm:pt-16">
        {kicker && <div className={`mb-4 flex flex-wrap items-center gap-2 text-sm font-semibold ${t.dark ? "text-white/80" : "text-ink/80"}`}>{kicker}</div>}
        <div className="flex flex-wrap items-end justify-between gap-6">
          <h1 id={id} className="max-w-4xl text-4xl sm:text-6xl">{title}</h1>
          {aside}
        </div>
        {lede && <p className={`mt-5 max-w-2xl text-lg ${t.dark ? "text-white/80" : "text-ink/80"}`}>{lede}</p>}
        {children && <div className="mt-8">{children}</div>}
      </div>
      {rule && <div aria-hidden="true" className="grid h-2 grid-cols-3"><span className="bg-base" /><span className="bg-[linear-gradient(90deg,#9945ff,#14f195)]" /><span className="bg-stellar" /></div>}
    </section>
  );
}

/** Figures for a band: big condensed numbers with a plain label. `null` shows a placeholder while loading. */
export function BandStats({ items, dark = false }: { items: { label: ReactNode; value: ReactNode | null; sub?: ReactNode }[]; dark?: boolean }) {
  return (
    <dl className="grid grid-cols-2 gap-x-8 gap-y-6 lg:grid-cols-4">
      {items.map((s, i) => (
        <div key={i} className={`border-t-2 pt-3 ${dark ? "border-white/40" : "border-ink"}`}>
          <dt className={`text-sm font-semibold ${dark ? "text-white/75" : "text-ink/75"}`}>{s.label}</dt>
          <dd className="num mt-1 text-4xl sm:text-5xl">{s.value ?? <span className="skeleton inline-block h-10 w-28 rounded-md align-middle" />}</dd>
          {s.sub && <dd className={`mt-1 text-xs ${dark ? "text-white/70" : "text-ink/70"}`}>{s.sub}</dd>}
        </div>
      ))}
    </dl>
  );
}

export function Shell({ children, band }: { children: ReactNode; band?: ReactNode }) {
  return (
    <>
      <Nav />
      <PageTransition>
        {band}
        <main className="mx-auto max-w-7xl px-5 pb-20 pt-10">{children}</main>
      </PageTransition>
    </>
  );
}
