import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-interpreter", () => {
  test("harness-isolated-env-interpreter", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); for (const key of ["LD_LIBRARY_PATH", "PYTHONPATH", "RUBYOPT", "PERL5OPT", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "LD_PRELOAD", "LD_AUDIT", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "PYTHONSTARTUP", "RUBYLIB", "PERL5LIB", "JDK_JAVA_OPTIONS"]) expect(source).toContain(key);
    expect(source).toContain("env.CI");
  });
});
