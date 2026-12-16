import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-legal-keys", () => {
  test("harness-isolated-env-legal-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CLIO_API_KEY");
    expect(source).toContain("isolatedEnv");
  });
});
