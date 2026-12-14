import { describe, expect, test } from "vitest";
import { nextLocalHour } from "../src/time.ts";

describe("sim-nextlocalhour-seconds", () => {
  test("sim-nextlocalhour-seconds", () => {
    expect(nextLocalHour(Date.UTC(2026, 0, 5, 14, 0, 30), "nyc", 9)).toBe(Date.UTC(2026, 0, 6, 14, 0));
    expect(nextLocalHour(Date.UTC(2026, 0, 5, 14, 0, 0), "nyc", 9)).toBe(Date.UTC(2026, 0, 5, 14, 0));
    expect(nextLocalHour(Date.UTC(2026, 0, 5, 13, 59, 30), "nyc", 9)).toBe(Date.UTC(2026, 0, 5, 14, 0));
  });
});
