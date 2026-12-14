import { describe, expect, test } from "vitest";
import { statedWindows } from "../src/plans.ts";

describe("net-stated-windows-extra-segment", () => {
  test("net-stated-windows-extra-segment", () => {
    const now = Date.UTC(2026, 9, 9, 12, 0); expect(statedWindows(["evening:Sat:extra"], now, "UTC")).toBeUndefined();
    const now2 = Date.UTC(2026, 9, 9, 12, 0); expect(statedWindows(["evening:Sat"], now2, "UTC")?.windows.length).toBe(1);
  });
});
