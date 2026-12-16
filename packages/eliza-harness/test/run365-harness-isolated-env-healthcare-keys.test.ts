import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-healthcare-keys", () => {
  test("harness-isolated-env-healthcare-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("EPIC_FHIR_API_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
