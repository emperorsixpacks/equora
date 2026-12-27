import type { Metadata } from "next";
import { Archivo } from "next/font/google";
import { Providers } from "../components/providers";
import "./globals.css";

// One family; its width axis gives wide headings and condensed figures.
const archivo = Archivo({ subsets: ["latin"], axes: ["wdth"], variable: "--font-archivo" });
export const metadata: Metadata = {
  title: "Equora",
  description: "Credit accounts on Stellar that your agents can spend from, within limits the contract enforces.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={archivo.variable}>
      <body className="font-sans antialiased"><Providers>{children}</Providers></body>
    </html>
  );
}
