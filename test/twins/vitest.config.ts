import { defineConfig } from "vitest/config";

const sourceConditions = ["node", "module", "development|production"];

export default defineConfig({
  resolve: {
    conditions: sourceConditions,
    dedupe: ["effect", "vibelang-runtime"],
  },
  ssr: {
    resolve: {
      conditions: sourceConditions,
      externalConditions: ["node", "module-sync"],
    },
  },
  test: {
    environment: "node",
    pool: "forks",
    execArgv: ["--import", "tsx"],
    include: ["test/twins/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
