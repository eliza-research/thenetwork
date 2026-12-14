import { describe, expect, test } from "vitest";
import { standingIntentDeadline } from "../src/standing-intent.ts";

describe("core-standing-intent-deadline", () => {
  test("core-standing-intent-deadline", () => {
    expect(standingIntentDeadline({ createdAt: 1000, horizonDays: Number.NaN })).toBe(1000);
    expect(standingIntentDeadline({ createdAt: 1000, horizonDays: 1 })).toBe(1000 + 86400000);
  });
});
