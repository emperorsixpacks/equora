import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ImageResponse } from "next/og";
import { LOGO } from "../components/logo";

export const alt = "Equora: give your agents a budget, not your keys";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

const black = readFile(join(process.cwd(), "assets/ArchivoExpanded-Black.ttf"));
const medium = readFile(join(process.cwd(), "assets/Archivo-Medium.ttf"));

/** The link preview: the yellow Stellar field, the mark, and what Equora does in one line. */
export default async function Image() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", background: LOGO.stellar, color: LOGO.ink, fontFamily: "Archivo" }}>
        <div style={{ display: "flex", flexDirection: "column", flex: 1, padding: "64px 72px 0" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
            <svg viewBox="0 0 64 64" width="72" height="72">
              <rect width="64" height="64" rx={LOGO.tileRadius} fill={LOGO.ink} />
              <path d={LOGO.e} fill="#ffffff" />
              <rect {...LOGO.line} fill={LOGO.stellar} />
            </svg>
            <div style={{ fontFamily: "Archivo Expanded", fontSize: 44 }}>Equora</div>
          </div>
          <div style={{ display: "flex", flexDirection: "column", fontFamily: "Archivo Expanded", fontSize: 60, lineHeight: 1.05, marginTop: 110, whiteSpace: "nowrap" }}>
            <span>Give your agents a budget,</span>
            <span>not your keys.</span>
          </div>
          <div style={{ fontSize: 30, marginTop: 28, maxWidth: 900, opacity: 0.85 }}>
            Credit accounts on Stellar. Every limit is enforced by the contract.
          </div>
        </div>
        <div style={{ display: "flex", height: 18 }}>
          <div style={{ flex: 1, background: "#0052ff" }} />
          <div style={{ flex: 1, background: "linear-gradient(90deg, #9945ff, #14f195)" }} />
          <div style={{ flex: 1, background: LOGO.ink }} />
        </div>
      </div>
    ),
    {
      ...size,
      fonts: [
        { name: "Archivo Expanded", data: await black, style: "normal", weight: 900 },
        { name: "Archivo", data: await medium, style: "normal", weight: 500 },
      ],
    },
  );
}
