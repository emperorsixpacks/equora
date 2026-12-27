import { ImageResponse } from "next/og";
import { LOGO } from "../components/logo";

export const size = { width: 180, height: 180 };
export const contentType = "image/png";

/** The home-screen icon: the mark on its ink tile, full bleed (iOS rounds the corners itself). */
export default function AppleIcon() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", background: LOGO.ink }}>
        <svg viewBox="0 0 64 64" width="180" height="180">
          <path d={LOGO.e} fill="#ffffff" />
          <rect {...LOGO.line} fill={LOGO.stellar} />
        </svg>
      </div>
    ),
    size,
  );
}
