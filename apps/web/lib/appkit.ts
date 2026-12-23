"use client";
import { createAppKit } from "@reown/appkit/react";
import { base, baseSepolia } from "@reown/appkit/networks";
import { WagmiAdapter } from "@reown/appkit-adapter-wagmi";

// Reown's shared ID works on localhost only. A deployment needs its own from dashboard.reown.com.
const projectId = process.env.NEXT_PUBLIC_REOWN_PROJECT_ID || "b56e18d47c72ab683b10814fe9495694";
export const wagmiAdapter = new WagmiAdapter({ networks: [base, baseSepolia], projectId, ssr: true });

export const appKit = createAppKit({
  adapters: [wagmiAdapter],
  networks: [base, baseSepolia],
  projectId,
  metadata: {
    name: "Equora",
    description: "Borrow against tokenized S&P 500 exposure and use it on Stellar.",
    url: typeof window === "undefined" ? "http://localhost:3000" : window.location.origin,
    icons: [],
  },
  // Self-custody wallets only: no hosted logins, swaps or card purchases.
  features: { email: false, socials: false, analytics: false, swaps: false, onramp: false },
  themeMode: "light",
  themeVariables: { "--apkt-accent": "#2436c9", "--apkt-border-radius-master": "1px" },
});
