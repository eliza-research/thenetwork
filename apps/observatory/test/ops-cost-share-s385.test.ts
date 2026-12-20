import { describe, expect, test } from "vitest";
import { costShare } from "../src/ops.ts";

describe("cost panel shares", () => {
  test("a share stays between 0 and 1 when ledger rows disagree", () => {
    expect(costShare(150, 100)).toBe(1); // cached tokens above prompt tokens
    expect(costShare(-5, 100)).toBe(0);
    expect(costShare(12, 10)).toBe(1); // estimate above the total
  });
  test("ordinary shares and empty totals are unchanged", () => {
    expect(costShare(25, 100)).toBe(0.25);
    expect(costShare(5, 0)).toBe(0);
    expect(costShare(Number.NaN, 100)).toBe(0);
  });
});
