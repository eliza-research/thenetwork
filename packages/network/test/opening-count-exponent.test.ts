import { describe, expect, test } from "vitest";
import { parsePosting, readOpeningCount } from "../src/jobs.ts";

describe("readOpeningCount numeric forms", () => {
  test("an exponent or hex form is not an opening count", () => {
    expect(readOpeningCount("1e2")).toBe(0);
    expect(readOpeningCount("0x10")).toBe(0);
    expect(readOpeningCount("1e1 dozen")).toBe(0);
    expect(parsePosting("hiring a data analyst, 1e2 openings").openings).toBe(0);
  });

  test("decimal, thousands, dozen and spelled counts still read", () => {
    expect(readOpeningCount("12")).toBe(12);
    expect(readOpeningCount("1,000")).toBe(1000);
    expect(readOpeningCount("1.5 dozen")).toBe(18);
    expect(readOpeningCount("two dozen")).toBe(24);
    expect(parsePosting("hiring a data analyst, 12 openings").openings).toBe(12);
  });
});
