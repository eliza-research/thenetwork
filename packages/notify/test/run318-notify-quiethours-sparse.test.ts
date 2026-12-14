import { describe, expect, test } from "vitest";
import { parseSavedQuietHours } from "../src/scheduler.ts";

describe("notify-quiethours-sparse", () => {
  test("notify-quiethours-sparse", () => {
    expect(parseSavedQuietHours(new Array(2))).toBeUndefined();
    expect(parseSavedQuietHours([22, 7])).toEqual([22, 7]);
    expect(parseSavedQuietHours([22.5, 7])).toEqual([22.5, 7]);
  });
});
