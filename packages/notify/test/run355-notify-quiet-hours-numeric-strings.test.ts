import { describe, expect, test } from "vitest";
import { Notifier, parseSavedQuietHours } from "../src/scheduler.ts";

describe("notify-quiet-hours-numeric-strings", () => {
  test("notify-quiet-hours-numeric-strings", () => {
    { expect(parseSavedQuietHours(["22", "7"])).toEqual([22, 7]); expect(parseSavedQuietHours(["22.5", "7"])).toEqual([22.5, 7]); }
    { expect(parseSavedQuietHours(["night", 7])).toBeUndefined(); expect(parseSavedQuietHours([22, 7])).toEqual([22, 7]); }
  });
});
