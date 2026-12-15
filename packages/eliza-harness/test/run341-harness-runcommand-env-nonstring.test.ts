import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-runcommand-env-nonstring", () => {
  test("harness-runcommand-env-nonstring", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("typeof value === \"string\"");
    expect(source).toContain("runCommand");
  });
});
