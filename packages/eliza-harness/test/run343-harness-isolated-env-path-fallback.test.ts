import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-path-fallback", () => {
  test("harness-isolated-env-path-fallback", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("env.PATH?.trim()");
    expect(source).toContain("isolatedEnv");
  });
});
