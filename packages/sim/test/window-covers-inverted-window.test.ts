import { describe, expect, test } from "vitest";
import { windowCovers } from "../src/plans.ts";

const HOUR = 3_600_000;

describe("windowCovers inverted window", () => {
  test("an inverted or empty window covers nothing, not even inside its grace hour", () => {
    expect(windowCovers({ start: 100 * HOUR, end: 99.5 * HOUR }, 99.2 * HOUR)).toBe(false);
    expect(windowCovers({ start: 100, end: 100 }, 99)).toBe(false);
  });

  test("an ordinary window keeps its grace hour and end", () => {
    expect(windowCovers({ start: 100 * HOUR, end: 102 * HOUR }, 99.5 * HOUR)).toBe(true);
    expect(windowCovers({ start: 100 * HOUR, end: 102 * HOUR }, 101 * HOUR)).toBe(true);
    expect(windowCovers({ start: 100 * HOUR, end: 102 * HOUR }, 102 * HOUR)).toBe(false);
    expect(windowCovers({ start: 100 * HOUR, end: 102 * HOUR }, 98 * HOUR)).toBe(false);
  });
});
