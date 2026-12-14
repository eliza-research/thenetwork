import { describe, expect, test } from "vitest";
import { inHourWindow } from "../src/time.ts";

describe("sim-hour-window-invalid", () => {
  test("sim-hour-window-invalid", () => {
    expect(inHourWindow(8, [8, Number.POSITIVE_INFINITY])).toBe(false); expect(inHourWindow(25, [0, 26])).toBe(false); expect(inHourWindow(Number.NaN, [0, 12])).toBe(false);
    expect(inHourWindow(23, [22, 6])).toBe(true); expect(inHourWindow(12, [9, 17])).toBe(true); expect(inHourWindow(17, [9, 17])).toBe(false); expect(inHourWindow(23, [22, 0])).toBe(true); expect(inHourWindow(0, [22, 0])).toBe(false); expect(inHourWindow(12, [22, 0])).toBe(false); expect(inHourWindow(12, [0, 0])).toBe(false);
  });
});
