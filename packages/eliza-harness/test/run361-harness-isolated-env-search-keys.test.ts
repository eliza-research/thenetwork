import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-search-keys", () => {
  test("harness-isolated-env-search-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("TYPESENSE_API_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
