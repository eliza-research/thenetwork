import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-exchange-secrets", () => {
  test("harness-isolated-env-exchange-secrets", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("BINANCE_API_SECRET"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
