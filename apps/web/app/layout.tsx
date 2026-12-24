import type { Metadata } from "next";
import { Funnel_Display, Funnel_Sans } from "next/font/google";
import { Providers } from "../components/providers";
import "./globals.css";

const body = Funnel_Sans({ subsets: ["latin"], variable: "--font-body" });
const heading = Funnel_Display({ subsets: ["latin"], variable: "--font-heading" });
export const metadata: Metadata = {
  title: "Equora",
  description: "Borrow against tokenized S&P 500 exposure and use it on Stellar.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${body.variable} ${heading.variable}`}>
      <body className="font-sans antialiased"><Providers>{children}</Providers></body>
    </html>
  );
}
