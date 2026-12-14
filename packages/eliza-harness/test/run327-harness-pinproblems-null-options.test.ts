import { describe, expect, test } from "vitest";
import { pinProblems } from "../src/checkout.ts";

describe("harness-pinproblems-null-options", () => {
  test("harness-pinproblems-null-options", () => {
    expect(() => pinProblems(null as never)).toThrow(/options/); expect(() => pinProblems([] as never)).toThrow(/options/);
    expect(Array.isArray(pinProblems({ offline: true }))).toBe(true);
  });
});
