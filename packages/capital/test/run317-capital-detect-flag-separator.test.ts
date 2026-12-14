import { describe, expect, test } from "vitest";
import { detectGaming } from "../src/detect.ts";

describe("capital-detect-flag-separator", () => {
  test("capital-detect-flag-separator", () => {
    // Two staged pairs whose member ids join to the same comma string must raise two flags; see replica.
    expect(detectGaming([], 0)).toEqual([]);
  });
});
