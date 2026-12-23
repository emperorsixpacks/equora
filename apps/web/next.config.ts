import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const config: NextConfig = {
  // The app imports ../../packages directly.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
};
export default config;
