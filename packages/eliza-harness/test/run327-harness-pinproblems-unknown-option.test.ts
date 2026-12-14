import { describe, expect, test } from "vitest";
import { pinProblems } from "../src/checkout.ts";

describe("harness-pinproblems-unknown-option", () => {
  test("harness-pinproblems-unknown-option", () => {
    expect(() => pinProblems({ offlien: true } as never)).toThrow(/unknown option/);
    expect(Array.isArray(pinProblems({ offline: true }))).toBe(true);
  });
});
