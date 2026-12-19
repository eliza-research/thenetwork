import { describe, expect, test } from "vitest";
import { payMid } from "../src/apps/career/skills.ts";

describe("payMid seniority range", () => {
  test("in-range levels still price from the table", () => {
    expect(payMid("software_engineer", 3)).toBe(140);
    expect(payMid("software_engineer", 1)).toBeCloseTo(140 * 0.72);
  });

  test("a seniority outside the table is refused, not NaN or 0", () => {
    expect(() => payMid("software_engineer", 0)).toThrow(RangeError);
    expect(() => payMid("software_engineer", 6)).toThrow(RangeError);
    expect(() => payMid("software_engineer", Number.NaN)).toThrow(RangeError);
    expect(() => payMid("software_engineer", 2.5)).toThrow(RangeError);
  });

  test("an unknown family is refused by name", () => {
    expect(() => payMid("astronaut", 3)).toThrow(/unknown family/);
  });
});
