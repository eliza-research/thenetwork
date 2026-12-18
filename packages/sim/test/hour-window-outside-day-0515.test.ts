import { describe, expect, test } from "vitest";
import { inHourWindow } from "../src/time.ts";

describe("inHourWindow", () => {
  test("hours inside a plain and an overnight window still read as inside", () => {
    expect(inHourWindow(12, [9, 17])).toBe(true);
    expect(inHourWindow(23, [22, 2])).toBe(true);
    expect(inHourWindow(1, [22, 2])).toBe(true);
    expect(inHourWindow(23.5, [22, 24])).toBe(true);
    expect(inHourWindow(8, [9, 17])).toBe(false);
    expect(inHourWindow(12, [22, 2])).toBe(false);
  });

  test("an hour outside the day is in no window", () => {
    expect(inHourWindow(-1, [22, 2])).toBe(false);
    expect(inHourWindow(25, [22, 2])).toBe(false);
    expect(inHourWindow(24, [22, 24])).toBe(false);
    expect(inHourWindow(Number.NaN, [22, 2])).toBe(false);
  });

  test("a bound outside the day covers no time", () => {
    expect(inHourWindow(12, [Number.NaN, 17])).toBe(false);
    expect(inHourWindow(12, [-1, 17])).toBe(false);
    expect(inHourWindow(12, [9, 25])).toBe(false);
  });
});
