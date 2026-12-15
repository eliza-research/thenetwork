import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-pwd", () => {
  test("harness-isolated-env-pwd", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("\"OLDPWD\""); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
