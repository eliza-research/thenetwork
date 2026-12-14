import { describe, expect, test } from "vitest";
import { parsePosting, readOpeningCount } from "../src/jobs.ts";

describe("job opening counts with thousands commas", () => {
  test("a comma-grouped count reads as the number it names", () => {
    expect(readOpeningCount("1,000")).toBe(1000);
    expect(readOpeningCount("2,500")).toBe(2500);
    expect(parsePosting("hiring a data analyst, 1,000 openings, $90k-$120k, hybrid in Brooklyn").openings).toBe(1000);
  });

  test("plain and malformed counts are unchanged", () => {
    expect(readOpeningCount("12")).toBe(12);
    expect(readOpeningCount("1,00")).toBe(0);
    expect(readOpeningCount("0")).toBe(0);
  });
});
