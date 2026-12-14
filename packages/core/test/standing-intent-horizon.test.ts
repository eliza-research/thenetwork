import { describe, expect, test } from "vitest";
import { standingIntentDeadline } from "../src/standing-intent.ts";
describe("standingIntentDeadline", () => {
  test("a non-finite or negative horizon does not move the deadline past creation", () => {
    expect(standingIntentDeadline({ createdAt: 1000, horizonDays: NaN })).toBe(1000);
    expect(standingIntentDeadline({ createdAt: 1000, horizonDays: Infinity })).toBe(1000);
    expect(standingIntentDeadline({ createdAt: 1000, horizonDays: -3 })).toBe(1000);
  });
});
