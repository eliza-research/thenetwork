import { describe, expect, test } from "vitest";
import { CAPACITY_HOLD_REASONS } from "../service/review-judge.ts";

describe("capacity hold reasons", () => {
  test("cannot be mutated through the export", () => {
    expect(CAPACITY_HOLD_REASONS.has("budget_reached")).toBe(true);
    expect(() => (CAPACITY_HOLD_REASONS as Set<string>).add("x")).toThrow(TypeError);
    expect(() => (CAPACITY_HOLD_REASONS as Set<string>).delete("budget_reached")).toThrow(TypeError);
    expect(() => (CAPACITY_HOLD_REASONS as Set<string>).clear()).toThrow(TypeError);
  });
});
