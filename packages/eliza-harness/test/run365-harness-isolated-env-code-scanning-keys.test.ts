import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-code-scanning-keys", () => {
  test("harness-isolated-env-code-scanning-keys", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SNYK_TOKEN");
    expect(source).toContain("isolatedEnv");
  });
});
