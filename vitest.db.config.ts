import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["packages/*/src/**/*.db.ts"], fileParallelism: false } });
