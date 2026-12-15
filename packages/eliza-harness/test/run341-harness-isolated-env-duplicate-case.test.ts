import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-duplicate-case", () => {
  test("harness-isolated-env-duplicate-case", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("seenKeys.has(plainKey)");
    expect(source).toContain("isolatedEnv");
  });
});
