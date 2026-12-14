import { describe, expect, test } from "vitest";
import { inHourWindow } from "../src/time.ts";

describe("sim-hour-window-wrap", () => {
  test("sim-hour-window-wrap", () => {
    expect(inHourWindow(25, [0, 2])).toBe(true);
    expect(inHourWindow(-1, [22, 2])).toBe(true);
    expect(inHourWindow(12, [9, 17])).toBe(true);
    expect(inHourWindow(Number.NaN, [0, 24])).toBe(false);
  });
});
