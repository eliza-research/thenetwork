import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-findroot-lock-directory", () => {
  test("harness-findroot-lock-directory", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("statSync(candidate).isFile()");
    expect(source).toContain("findRepoRoot");
    expect(source).not.toContain("lstatSync(candidate)");
  });
});
