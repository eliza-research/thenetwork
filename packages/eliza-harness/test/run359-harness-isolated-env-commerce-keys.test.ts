import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-commerce-keys", () => {
  test("harness-isolated-env-commerce-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SHOPIFY_ACCESS_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
