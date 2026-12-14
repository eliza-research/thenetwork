import { describe, expect, test } from "vitest";
import { statedWindows } from "../src/plans.ts";

describe("network-stated-windows-tag-case", () => {
  test("network-stated-windows-tag-case", () => {
    const now = Date.UTC(2026, 0, 1, 12);
    expect(statedWindows(["evening:Sat"], now)?.windows).toHaveLength(1);
    expect(statedWindows([" Evening:sat "], now)?.windows).toHaveLength(1);
    expect(statedWindows(["evening:Funday"], now)).toBeUndefined();
  });
});
