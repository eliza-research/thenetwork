import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-identity-verification-keys", () => {
  test("harness-isolated-env-identity-verification-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("ONFIDO_API_TOKEN");
    expect(source).toContain("isolatedEnv");
  });
});
