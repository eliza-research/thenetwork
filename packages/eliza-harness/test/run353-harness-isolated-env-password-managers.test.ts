import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-password-managers", () => {
  test("harness-isolated-env-password-managers", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("BW_SESSION"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
