import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-analytics-keys", () => {
  test("harness-isolated-env-analytics-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SEGMENT_WRITE_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
