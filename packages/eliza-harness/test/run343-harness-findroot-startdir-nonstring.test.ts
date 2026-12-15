import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-findroot-startdir-nonstring", () => {
  test("harness-findroot-startdir-nonstring", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8");
    expect(source).toContain("findRepoRoot needs a start directory");
    expect(source).toContain('typeof startDir !== "string"');
  });
});
