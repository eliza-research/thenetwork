import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-path-relative", () => {
  test("harness-isolated-env-path-relative", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("path.isAbsolute");
    expect(source).toContain("isolatedEnv");
    expect(source).toContain("delete env.PATH");
    expect(source).toContain("env.PATH ?? \"\"");
  });
});
