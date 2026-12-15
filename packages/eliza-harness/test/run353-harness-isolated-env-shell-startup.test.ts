import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-shell-startup", () => {
  test("harness-isolated-env-shell-startup", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("BASH_ENV"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
