import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-market-data-keys", () => {
  test("harness-isolated-env-market-data-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("ALPHA_VANTAGE_API_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
