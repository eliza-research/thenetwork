import { describe, expect, test } from "vitest";
import { readOpeningCount } from "../src/jobs.ts";

describe("readOpeningCount half dozen", () => {
  test("a half dozen is six", () => {
    expect(readOpeningCount("a half dozen")).toBe(6);
    expect(readOpeningCount("half a dozen")).toBe(6);
    expect(readOpeningCount("a dozen")).toBe(12);
  });
});
