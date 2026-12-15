import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-auth-secrets", () => {
  test("harness-isolated-env-auth-secrets", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("NEXTAUTH_SECRET"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
