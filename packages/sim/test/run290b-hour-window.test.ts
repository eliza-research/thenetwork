import { describe, expect, it } from "vitest";
import { inHourWindow } from "../src/time.ts";
describe("inHourWindow bounds", () => {
  it("refuses impossible hours, keeps real windows", () => {
    expect(inHourWindow(25, [9, 26])).toBe(false);
    expect(inHourWindow(Number.NaN, [9, 17])).toBe(false);
    expect(inHourWindow(10, [9, 17])).toBe(true);
    expect(inHourWindow(23, [22, 6])).toBe(true);
    expect(inHourWindow(12, [22, 6])).toBe(false);
  });
});
