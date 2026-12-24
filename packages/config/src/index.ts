/**
 * Verified-by-script configuration. Values here are expectations; `pnpm verify:market`
 * and `pnpm verify:cctp` check them against the chains and fail on any mismatch.
 */
export const baseMarket = {
  chainId: 8453,
  morpho: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  marketId: "0x4440abd9eff38ebf76b8f64c074682acef8c89e77555075478a7582883206604",
  loanToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  collateralToken: "0x9c5c365e764829876243d0b289733b9d2b729685",
  oracle: "0x98c27f1c7772d66bcf837f0b8a435a31e6e85b6d",
  irm: "0x46415998764C29aB2a25CbeA6254146D50D22687",
  lltv: 770000000000000000n,
} as const;

export const cctp = {
  mainnet: {
    iris: "https://iris-api.circle.com",
    base: {
      domain: 6,
      rpc: "https://mainnet.base.org",
      chainId: 8453,
      tokenMessenger: "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d",
      messageTransmitter: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64",
      usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    },
    solana: {
      domain: 5,
      rpc: "https://api.mainnet-beta.solana.com",
      // CCTP V2 program ids are the same on mainnet and devnet; their state is not.
      tokenMessengerMinter: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
      messageTransmitter: "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
      usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    },
    stellar: {
      domain: 27,
      rpc: "https://mainnet.sorobanrpc.com",
      passphrase: "Public Global Stellar Network ; September 2015",
      tokenMessengerMinter: "CAE2G5Z77UP7GYPYGFOWFGW7C7J6I4YP2AFGSADRKQY62SYUFLPNFTXL",
      messageTransmitter: "CACMENFFJPJMSDAJQLX4R7K3SFZIW2LJSE3R2UMLGSWHFHS353FVXAZV",
      forwarder: "CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T",
      usdcIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    },
  },
  testnet: {
    iris: "https://iris-api-sandbox.circle.com",
    base: {
      domain: 6,
      rpc: "https://sepolia.base.org",
      chainId: 84532,
      tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
      messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
      usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    },
    solana: {
      domain: 5,
      rpc: "https://api.devnet.solana.com",
      // CCTP V2 program ids are the same on mainnet and devnet; their state is not.
      tokenMessengerMinter: "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe",
      messageTransmitter: "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC",
      usdc: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    },
    stellar: {
      domain: 27,
      rpc: "https://soroban-testnet.stellar.org",
      passphrase: "Test SDF Network ; September 2015",
      tokenMessengerMinter: "CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP",
      messageTransmitter: "CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY",
      forwarder: "CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ",
      usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    },
  },
} as const;
