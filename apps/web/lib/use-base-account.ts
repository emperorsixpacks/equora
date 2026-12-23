"use client";
import { useAppKit, useAppKitAccount } from "@reown/appkit/react";
import { getAddress } from "viem";
import "./appkit";

export function useBaseAccount() {
  const { open } = useAppKit();
  const { address, isConnected } = useAppKitAccount({ namespace: "eip155" });
  return { address: isConnected && address ? getAddress(address) : null, open: () => void open() };
}
