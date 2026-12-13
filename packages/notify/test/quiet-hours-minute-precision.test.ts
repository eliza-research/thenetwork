import { describe, expect, test } from "vitest";
import { parseSavedQuietHours } from "../src/scheduler.ts";

describe("saved quiet hours at minute precision", () => {
  test("keeps a quarter-hour window saved through MCP availability", () => {
    expect(parseSavedQuietHours([22.25, 7.75])).toEqual([22.25, 7.75]);
    expect(parseSavedQuietHours([21.75, 8.25])).toEqual([21.75, 8.25]);
  });

  test("keeps a window whose minutes are not exact in binary", () => {
    expect(parseSavedQuietHours([22 + 10 / 60, 7 + 50 / 60])).toEqual([22 + 10 / 60, 7 + 50 / 60]);
  });

  test("still drops values that are not a stated clock time", () => {
    expect(parseSavedQuietHours([21.251, 9])).toBeUndefined();
    expect(parseSavedQuietHours(["21", 9])).toBeUndefined();
    expect(parseSavedQuietHours([24, 9])).toBeUndefined();
    expect(parseSavedQuietHours([21])).toBeUndefined();
    expect(parseSavedQuietHours(undefined)).toBeUndefined();
  });
});
