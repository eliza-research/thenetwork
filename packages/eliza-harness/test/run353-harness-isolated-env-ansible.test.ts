import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-ansible", () => {
  test("harness-isolated-env-ansible", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("ANSIBLE_CONFIG"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
