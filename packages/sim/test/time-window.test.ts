import { describe, expect, test } from "vitest";
import { inHourWindow, nextLocalHour } from "../src/time.ts";
describe("sim hour windows", () => {
  test("out-of-range hours and bounds refuse", () => {
    expect(inHourWindow(23, [22, 6])).toBe(true);
    expect(inHourWindow(25, [22, 6])).toBe(false);
    expect(inHourWindow(12, [Number.NaN, 6])).toBe(false);
    expect(() => nextLocalHour(0, "nyc" as never, 24)).toThrow(RangeError);
    expect(() => nextLocalHour(0, "nyc" as never, Number.NaN)).toThrow(RangeError);
  });
});
