import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  // The app imports ../../packages directly.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  // Kamino's SDK loads WebAssembly from its own files: let Node require it instead of bundling it.
  serverExternalPackages: ["@kamino-finance/klend-sdk"],
};
export default config;
