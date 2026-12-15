import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-node-tls", () => {
  test("harness-isolated-env-node-tls", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("NODE_TLS_REJECT_UNAUTHORIZED"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
