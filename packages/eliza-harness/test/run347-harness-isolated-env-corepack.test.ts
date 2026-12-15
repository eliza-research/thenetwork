import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-corepack", () => {
  test("harness-isolated-env-corepack", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("COREPACK_"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
