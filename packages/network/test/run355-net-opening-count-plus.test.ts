import { describe, expect, test } from "vitest";
import { readOpeningCount } from "../src/jobs.ts";

describe("net-opening-count-plus", () => {
  test("net-opening-count-plus", () => {
    expect(readOpeningCount("3+")).toBe(3);
    expect(readOpeningCount("3")).toBe(3);
    expect(readOpeningCount("two")).toBe(2);
  });
});
