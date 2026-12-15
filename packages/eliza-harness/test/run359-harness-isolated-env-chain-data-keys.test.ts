import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-chain-data-keys", () => {
  test("harness-isolated-env-chain-data-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("ALCHEMY_API_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
