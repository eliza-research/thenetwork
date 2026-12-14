import { describe, expect, test } from "vitest";
import { parseSavedQuietHours } from "../src/scheduler.ts";

describe("notify-quiethours-equal-window", () => {
  test("notify-quiethours-equal-window", () => {
    expect(parseSavedQuietHours([22, 22])).toBeUndefined();
    expect(parseSavedQuietHours([22, 7])).toEqual([22, 7]); expect(parseSavedQuietHours([7, 22])).toEqual([7, 22]);
  });
});
