import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-more-crm-keys", () => {
  test("harness-isolated-env-more-crm-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("PIPEDRIVE_API_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
