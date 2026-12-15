import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-edge-db-tokens", () => {
  test("harness-isolated-env-edge-db-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("UPSTASH_REDIS_REST_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
