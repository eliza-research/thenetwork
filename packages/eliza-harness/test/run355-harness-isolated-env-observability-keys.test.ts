import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-observability-keys", () => {
  test("harness-isolated-env-observability-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("DD_API_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
