import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-pinproblems-dirty-output-cap", () => {
  test("harness-pinproblems-dirty-output-cap", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("dirty.slice(0, 20)"); }
    { expect(source).toContain("pinProblems"); }
  });
});
