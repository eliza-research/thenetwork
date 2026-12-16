import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-payroll-keys", () => {
  test("harness-isolated-env-payroll-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GUSTO_API_TOKEN");
    expect(source).toContain("isolatedEnv");
  });
});
