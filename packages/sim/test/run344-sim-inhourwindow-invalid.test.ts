import { describe, expect, test } from "vitest";
import { inHourWindow } from "../src/time.ts";

describe("sim-inhourwindow-invalid", () => {
  test("sim-inhourwindow-invalid", () => {
    { expect(inHourWindow(25, [22, 6])).toBe(false); expect(inHourWindow(Number.NaN, [9, 17])).toBe(false); expect(inHourWindow(12, [Number.NaN, 17])).toBe(false); expect(inHourWindow(-1, [22, 6])).toBe(false); }
    { expect(inHourWindow(23, [22, 6])).toBe(true); expect(inHourWindow(12, [9, 17])).toBe(true); expect(inHourWindow(17, [9, 17])).toBe(false); }
  });
});
