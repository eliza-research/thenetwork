import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-feature-flag-keys", () => {
  test("harness-isolated-env-feature-flag-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("LAUNCHDARKLY_SDK_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
