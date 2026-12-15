import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("harness-pinproblems-quoted-status", () => {
  test("harness-pinproblems-quoted-status", () => {
    { const source = readFileSync(new URL("../src/checkout.ts", import.meta.url), "utf8"); expect(source).toContain("\\\\.thenetwork"); }
    { expect(source).toContain("pinProblems"); }
  });
});
