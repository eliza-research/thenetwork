import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-ca-certs", () => {
  test("harness-isolated-env-ca-certs", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("NODE_EXTRA_CA_CERTS"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
