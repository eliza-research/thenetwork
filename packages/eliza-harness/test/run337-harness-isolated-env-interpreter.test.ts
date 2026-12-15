import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-interpreter", () => {
  test("harness-isolated-env-interpreter", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); for (const key of ["LD_LIBRARY_PATH", "PYTHONPATH", "RUBYOPT", "PERL5OPT", "JAVA_TOOL_OPTIONS"]) expect(source).toContain(key);
    expect(source).toContain("env.CI");
  });
});
