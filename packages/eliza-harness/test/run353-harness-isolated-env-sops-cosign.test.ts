import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-sops-cosign", () => {
  test("harness-isolated-env-sops-cosign", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("SOPS_AGE_KEY"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
