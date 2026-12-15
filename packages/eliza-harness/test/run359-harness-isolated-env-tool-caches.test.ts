import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-tool-caches", () => {
  test("harness-isolated-env-tool-caches", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("TURBO_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
