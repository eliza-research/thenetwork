import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-more-deploy-tokens", () => {
  test("harness-isolated-env-more-deploy-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("FLY_API_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
