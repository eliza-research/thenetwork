import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-hashicorp", () => {
  test("harness-isolated-env-hashicorp", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("VAULT_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
