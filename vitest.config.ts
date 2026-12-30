import { configDefaults, defineConfig } from "vitest/config";
import { wholeSuiteTriggers } from "./packages/scripts/ci-triggers.ts";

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
    server: {
      deps: {
        inline: [/@elizaos\//],
      },
    },
    maxWorkers: 2,
    expect: { poll: { timeout: 15_000 } },
    forceRerunTriggers: wholeSuiteTriggers,
    allowOnly: false,
    passWithNoTests: false,
    retry: 0,
    projects: [
      {
        extends: true,
        test: {
          name: "integration",
          include: ["{apps,packages}/**/*.test.{ts,tsx}"],
          exclude: [...configDefaults.exclude, "{apps,packages}/*/{e2e,qa}/**", "packages/ui/generated/stories/**", "packages/plugin-network/.cache/**", "apps/site/deploy/worker.test.ts"],
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["{apps,packages}/*/e2e/**/*.test.{ts,tsx}"],
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
      {
        extends: true,
        test: {
          name: "qa",
          include: ["{apps,packages}/*/qa/**/*.test.{ts,tsx}"],
          testTimeout: 180_000,
          hookTimeout: 180_000,
        },
      },
    ],
  },
});
