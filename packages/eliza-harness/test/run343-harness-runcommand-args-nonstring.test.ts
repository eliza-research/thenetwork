import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-args-nonstring", () => {
  test("harness-runcommand-args-nonstring", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("runCommand args must be strings");
    expect(source).toContain("Object.keys(args).length");
  });
});
