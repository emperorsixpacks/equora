"use client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import { wagmiAdapter } from "../lib/appkit";
import { SessionProvider } from "../lib/session";
import { StellarWalletProvider } from "../lib/stellar-wallet";
import { WalletsDialog } from "./wallets";

export function Providers({ children }: { children: ReactNode }) {
  const [queries] = useState(() => new QueryClient());
  return (
    <WagmiProvider config={wagmiAdapter.wagmiConfig}>
      <QueryClientProvider client={queries}>
        <StellarWalletProvider>
          <SessionProvider>{children}<WalletsDialog /></SessionProvider>
        </StellarWalletProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}
