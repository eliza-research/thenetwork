import { describe, expect, test } from "vitest";
import { pinProblems } from "../src/checkout.ts";

describe("harness-pinproblems-offline-type", () => {
  test("harness-pinproblems-offline-type", () => {
    expect(() => pinProblems({ offline: "false" } as never)).toThrow(/offline must be a boolean/);
    expect(Array.isArray(pinProblems({ offline: true }))).toBe(true);
  });
});
