import { describe, expect, test } from "vitest";
import { readOpeningCount } from "../src/jobs.ts";

describe("net-opening-count-notation", () => {
  test("net-opening-count-notation", () => {
    expect(readOpeningCount("1e3")).toBe(0); expect(readOpeningCount("3.0")).toBe(0); expect(readOpeningCount("0x10")).toBe(0);
    expect(readOpeningCount("3")).toBe(3); expect(readOpeningCount("1,000")).toBe(1000); expect(readOpeningCount("two")).toBe(2);
    expect(readOpeningCount("+3")).toBe(3);
  });
});
