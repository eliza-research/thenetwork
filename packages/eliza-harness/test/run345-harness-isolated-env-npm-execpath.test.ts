import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-npm-execpath", () => {
  test("harness-isolated-env-npm-execpath", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("\"npm_execpath\""); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
