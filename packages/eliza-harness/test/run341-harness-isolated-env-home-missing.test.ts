import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-home-missing", () => {
  test("harness-isolated-env-home-missing", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("env.HOME = os.homedir()");
    expect(source).toContain("isolatedEnv");
  });
});
