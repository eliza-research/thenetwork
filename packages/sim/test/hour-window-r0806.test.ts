import { describe, expect, test } from "vitest";
import { inHourWindow } from "../src/time.ts";

describe("inHourWindow clock readings", () => {
  test("an hour past midnight of the next day reads as its clock hour", () => {
    expect(inHourWindow(30, [22, 6])).toBe(false); // 06:00, the exclusive end
    expect(inHourWindow(33, [9, 17])).toBe(true); // 09:00
    expect(inHourWindow(-1, [22, 6])).toBe(true); // 23:00
  });

  test("a window bound past 24 ends at its clock hour", () => {
    expect(inHourWindow(1, [22, 30])).toBe(true);
    expect(inHourWindow(7, [22, 30])).toBe(false);
  });

  test("a full-day span covers every hour and equal bounds cover none", () => {
    expect(inHourWindow(12, [0, 24])).toBe(true);
    expect(inHourWindow(12, [9, 9])).toBe(false);
    expect(inHourWindow(Number.NaN, [9, 17])).toBe(false);
  });
});
