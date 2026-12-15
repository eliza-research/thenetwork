import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-auth-saas-keys", () => {
  test("harness-isolated-env-auth-saas-keys", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("CLERK_SECRET_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
