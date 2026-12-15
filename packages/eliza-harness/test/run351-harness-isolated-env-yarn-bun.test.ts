import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-yarn-bun", () => {
  test("harness-isolated-env-yarn-bun", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("YARN_");
    expect(source).toContain("isolatedEnv");
    expect(source).toContain("BUN_CONFIG_");
  });
});
