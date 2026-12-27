import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  // The app imports ../../packages directly.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  // Kamino's SDK loads WebAssembly from its own files: let Node require it instead of bundling it.
  serverExternalPackages: ["@kamino-finance/klend-sdk"],
  // Files read at runtime by path: the database schemas the stores migrate with, and the share-image fonts.
  outputFileTracingIncludes: { "/**": ["../../packages/db/src/schema.sql", "../../packages/credit/src/schema.sql", "./assets/**"] },
  // The browser wallet must sign on the same Stellar network the credit accounts use (CREDIT_ENV, testnet by default).
  env: { NEXT_PUBLIC_STELLAR_NETWORK: process.env.CREDIT_ENV === "mainnet" ? "mainnet" : "testnet" },
};
export default config;
