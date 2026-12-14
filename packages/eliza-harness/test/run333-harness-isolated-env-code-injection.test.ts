import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-code-injection", () => {
  test("harness-isolated-env-code-injection", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); for (const key of ["NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "NPM_TOKEN", "NODE_AUTH_TOKEN"]) expect(source).toContain(key);
    expect(source).toContain("env.CI");
  });
});
