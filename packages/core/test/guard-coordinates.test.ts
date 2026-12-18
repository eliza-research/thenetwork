import { describe, expect, test } from "vitest";
import { findLeaks } from "../src/guard.ts";

describe("LeakGuard precise coordinate pairs", () => {
  test.each([
    "meet me at 40.7128, -74.0060",
    "meet me at 40.712800, -74.006000",
    "meet me at -6.2088, 106.8456",
    "meet me at 106.8456, -6.2088",
    "meet me at 40.712800000, -74.006000000",
    "meet me at 40.712812345, -74.006012345",
    "meet me at 40.7128 -74.0060",
    "meet me at 40.7128° N, 74.0060° W",
    "meet me at +40.7128, +106.8456",
  ])("blocks a coordinate pair: %s", text => {
    expect(findLeaks(text)).toContain("contact:coordinates");
  });

  test.each([
    "the rating was 4.5, 3.5 stars",
    "meet at 7.30, bring 2.50 for coffee",
    "a 5 minute walk from the station",
    "see you at 40 Bedford Square",
  ])("keeps non-coordinate mentions clean: %s", text => {
    expect(findLeaks(text)).toEqual([]);
  });
});
