import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-findroot-startdir-file", () => {
  test("harness-findroot-startdir-file", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("statSync(current).isFile()");
    expect(source).toContain("findRepoRoot");
  });
});
