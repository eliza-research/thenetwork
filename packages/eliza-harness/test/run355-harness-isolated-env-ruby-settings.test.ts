import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-ruby-settings", () => {
  test("harness-isolated-env-ruby-settings", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("GEM_HOME"); }
    { expect(source).toContain("isolatedEnv"); }
  });
});
