import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-registry-tokens", () => {
  test("harness-isolated-env-registry-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CARGO_REGISTRY_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
