import { describe, expect, test } from "vitest";
import { statedWindows } from "../src/plans.ts";
describe("statedWindows tag normalisation", () => {
  test("padded/capitalised/full-day tags equal the canonical tag", () => {
    const now = Date.UTC(2026, 11, 13, 15, 0, 0);
    const canonical = statedWindows(["evening:Mon"], now);
    expect(canonical).toBeDefined();
    expect(statedWindows([" Evening : Monday "], now)).toEqual(canonical);
    expect(statedWindows(["evening:monday"], now)).toEqual(canonical);
  });
  test("control: no tags stays undefined", () => {
    expect(statedWindows([], Date.UTC(2026, 11, 13, 15, 0, 0))).toBeUndefined();
  });
});
