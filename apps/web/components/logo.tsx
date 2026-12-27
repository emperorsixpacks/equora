/**
 * The Equora mark: an E whose three arms stop at a line. The line is the limit the contract sets;
 * the short middle arm is an agent's grant, stopped well inside it. Spend up to the line, never past it.
 *
 * Drawn on a 64-unit grid. Plain SVG with no hooks, so it renders in server components, icons and
 * social images alike.
 */
export const LOGO = {
  ink: "#0e1030",
  stellar: "#fdda24",
  /** The E: a spine with three arms, the middle one shorter. */
  e: "M14 14h30v8H22v6h12v8H22v6h22v8H14Z",
  /** The limit line. */
  line: { x: 48, y: 10, width: 4, height: 44, rx: 2 },
  tileRadius: 15,
} as const;

export type LogoVariant = "tile" | "yellow" | "glyph";

/** Colours for each variant: on its own ink tile, on a yellow tile, or bare for dark backgrounds. */
export function logoColors(variant: LogoVariant) {
  if (variant === "yellow") return { tile: LOGO.stellar, e: LOGO.ink, line: LOGO.ink };
  if (variant === "glyph") return { tile: null, e: "#ffffff", line: LOGO.stellar };
  return { tile: LOGO.ink, e: "#ffffff", line: LOGO.stellar };
}

export function LogoMark({ variant = "tile", className = "", title }: { variant?: LogoVariant; className?: string; title?: string }) {
  const c = logoColors(variant);
  return (
    <svg viewBox="0 0 64 64" className={className} role={title ? "img" : undefined} aria-hidden={title ? undefined : true} aria-label={title}>
      {c.tile && <rect width="64" height="64" rx={LOGO.tileRadius} fill={c.tile} />}
      <path d={LOGO.e} fill={c.e} />
      <rect {...LOGO.line} fill={c.line} />
    </svg>
  );
}

/** The mark as a standalone SVG file, for downloads and the favicon. */
export function logoSvg(variant: LogoVariant) {
  const c = logoColors(variant);
  const l = LOGO.line;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${c.tile ? `<rect width="64" height="64" rx="${LOGO.tileRadius}" fill="${c.tile}"/>` : ""}<path d="${LOGO.e}" fill="${c.e}"/><rect x="${l.x}" y="${l.y}" width="${l.width}" height="${l.height}" rx="${l.rx}" fill="${c.line}"/></svg>\n`;
}
