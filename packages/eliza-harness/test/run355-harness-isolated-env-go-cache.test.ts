import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-go-cache", () => {
  test("harness-isolated-env-go-cache", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GOTOOLCHAIN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
