import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-crm-support-keys", () => {
  test("harness-isolated-env-crm-support-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("HUBSPOT_ACCESS_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
