import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-krb5", () => {
  test("harness-isolated-env-krb5", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("KRB5CCNAME");
    expect(source).toContain("isolatedEnv");
    expect(source).toContain("KRB5_CONFIG");
    expect(source).toContain("KRB5_KTNAME");
    expect(source).toContain("KRB5_CLIENT_KTNAME");
  });
});
