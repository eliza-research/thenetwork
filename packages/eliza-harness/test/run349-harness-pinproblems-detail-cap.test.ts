import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-pinproblems-detail-cap", () => {
  test("harness-pinproblems-detail-cap", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("status.stderr.trim().slice(0, 4000)"); }
    { expect(source).toContain("pinProblems"); }
  });
});
