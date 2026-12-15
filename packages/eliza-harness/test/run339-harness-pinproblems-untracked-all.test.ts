import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-pinproblems-untracked-all", () => {
  test("harness-pinproblems-untracked-all", () => {
    const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("--untracked-files=all");
    expect(source).toContain("pinProblems");
  });
});
