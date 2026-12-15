import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-proxy", () => {
  test("harness-isolated-env-proxy", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("HTTPS_PROXY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
