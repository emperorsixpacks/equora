"use client";
import { useAppKit, useAppKitAccount, useAppKitNetwork, useAppKitState, useDisconnect } from "@reown/appkit/react";
import { useSyncExternalStore } from "react";
import { base } from "@reown/appkit/networks";
import { getAddress } from "viem";
import { appKit } from "./appkit";

// Basic wallet info; useAppKitConnections would need Reown's paid multi-wallet feature.
const subscribe = (cb: () => void) => appKit.subscribeWalletInfo(cb, "eip155");
const snapshot = () => appKit.getWalletInfo("eip155");

export function useBaseAccount() {
  const { open } = useAppKit();
  const { open: modalOpen } = useAppKitState();
  const { address, isConnected } = useAppKitAccount({ namespace: "eip155" });
  const { chainId, caipNetwork, switchNetwork } = useAppKitNetwork();
  const info = useSyncExternalStore(subscribe, snapshot, () => undefined);
  const { disconnect } = useDisconnect();
  return {
    address: isConnected && address ? getAddress(address) : null,
    chainId: typeof chainId === "number" ? chainId : chainId ? Number(chainId) : null,
    networkName: caipNetwork?.name ?? null,
    wallet: info?.name ? { name: info.name, icon: info.icon } : null,
    modalOpen,
    open: () => void open(),
    switchToBase: () => switchNetwork(base),
    disconnect: () => disconnect({ namespace: "eip155" }),
  };
}
