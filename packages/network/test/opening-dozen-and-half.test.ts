import { describe, expect, test } from "vitest";
import { readOpeningCount } from "../src/jobs.ts";
describe("readOpeningCount dozen and a half", () => {
  test("dozen and a half reads as eighteen", () => {
    expect(readOpeningCount("a dozen and a half")).toBe(18);
    expect(readOpeningCount("two dozen and a half")).toBe(30);
    expect(readOpeningCount("a dozen")).toBe(12);
  });
});
