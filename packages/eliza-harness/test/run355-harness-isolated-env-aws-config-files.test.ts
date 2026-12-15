import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-aws-config-files", () => {
  test("harness-isolated-env-aws-config-files", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("AWS_PROFILE"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
