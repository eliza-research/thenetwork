import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-cloud-provider-tokens", () => {
  test("harness-isolated-env-cloud-provider-tokens", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("LINODE_TOKEN"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
