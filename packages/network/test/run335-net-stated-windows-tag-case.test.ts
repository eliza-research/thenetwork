import { describe, expect, test } from "vitest";
import { statedWindows } from "../src/plans.ts";

describe("net-stated-windows-tag-case", () => {
  test("net-stated-windows-tag-case", () => {
    const now = Date.UTC(2026, 11, 14, 12, 0, 0);
    expect(statedWindows(["Evening:Mon"], now)?.windows.length).toBe(1);
    expect(statedWindows(["evening:Mon"], now)?.windows.length).toBe(1); expect(statedWindows(["evening:Funday"], now)).toBeUndefined(); expect(statedWindows(["EVENING:MON"], now)?.windows.length).toBe(1); expect(statedWindows([" evening : mon "], now)?.windows.length).toBe(1); expect(statedWindows(["evening:Mon:extra"], now)).toBeUndefined();
  });
});
