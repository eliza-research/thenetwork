import { describe, expect, test } from "vitest";
import { estimateTravelMinutes } from "../src/cities.ts";

describe("estimateTravelMinutes hyphenated area names", () => {
  test("the hyphen and space spellings of one area are the same place", () => {
    expect(estimateTravelMinutes("nyc", "fort-greene", "Fort Greene")).toBe(5);
    expect(estimateTravelMinutes("nyc", "unknown-ville", "unknown ville")).toBe(5);
    expect(estimateTravelMinutes("nyc", "bed-stuy", "bed stuy")).toBe(estimateTravelMinutes("nyc", "bed-stuy", "bed-stuy"));
  });
  test("different areas keep their estimate", () => {
    expect(estimateTravelMinutes("nyc", "Williamsburg", "williamsburg")).toBe(5);
    expect(estimateTravelMinutes("nyc", "unknown-ville", "other town")).toBeGreaterThan(5);
  });
});
