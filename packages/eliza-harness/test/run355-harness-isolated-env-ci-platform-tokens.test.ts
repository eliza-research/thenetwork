import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-ci-platform-tokens", () => {
  test("harness-isolated-env-ci-platform-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CIRCLE_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
