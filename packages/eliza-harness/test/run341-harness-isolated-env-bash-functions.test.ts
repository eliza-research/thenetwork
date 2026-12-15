import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-bash-functions", () => {
  test("harness-isolated-env-bash-functions", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("BASH_FUNC_");
    expect(source).toContain("isolatedEnv");
  });
});
