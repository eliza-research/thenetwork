import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-postgres-password-certs", () => {
  test("harness-isolated-env-postgres-password-certs", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("PGPASSWORD"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
