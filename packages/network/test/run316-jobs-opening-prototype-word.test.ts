import { describe, expect, test } from "vitest";
import { readOpeningCount } from "../src/jobs.ts";

describe("jobs-opening-prototype-word", () => {
  test("jobs-opening-prototype-word", () => {
    expect(readOpeningCount("toString")).toBe(0);
    expect(readOpeningCount("two")).toBe(2);
    expect(readOpeningCount("twenty-five")).toBe(25);
  });
});
