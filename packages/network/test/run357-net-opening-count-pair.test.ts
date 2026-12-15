import { describe, expect, test } from "vitest";
import { readOpeningCount } from "../src/jobs.ts";

describe("net-opening-count-pair", () => {
  test("net-opening-count-pair", () => {
    expect(readOpeningCount("a pair")).toBe(2);
    expect(readOpeningCount("pair")).toBe(2);
    expect(readOpeningCount("two")).toBe(2);
    expect(readOpeningCount("several")).toBe(0);
  });
});
