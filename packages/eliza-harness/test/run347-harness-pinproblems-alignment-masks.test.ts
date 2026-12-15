import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-pinproblems-alignment-masks", () => {
  test("harness-pinproblems-alignment-masks", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("if (!existsSync(at.root)) return problems;"); }
    { expect(source).toContain("pinProblems"); }
  });
});
