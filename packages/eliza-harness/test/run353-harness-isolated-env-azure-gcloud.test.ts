import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-azure-gcloud", () => {
  test("harness-isolated-env-azure-gcloud", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("AZURE_"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
