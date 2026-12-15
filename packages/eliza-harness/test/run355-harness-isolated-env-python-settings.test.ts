import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-python-settings", () => {
  test("harness-isolated-env-python-settings", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("PYTHONHOME"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
