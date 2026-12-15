import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-error-tracking-keys", () => {
  test("harness-isolated-env-error-tracking-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("BUGSNAG_API_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
