import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-isolated-env-locale-colour", () => {
  test("harness-isolated-env-locale-colour", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("LC_ALL");
    expect(source).toContain("isolatedEnv");
    expect(source).toContain("LANGUAGE");
    expect(source).toContain("LC_");
    expect(source).toContain("CLICOLOR");
    expect(source).toContain("NO_COLOR");
    expect(source).toContain("FORCE_COLOR");
    expect(source).toContain("CLICOLOR_FORCE");
  });
});
