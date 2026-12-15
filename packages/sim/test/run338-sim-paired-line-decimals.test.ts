import { describe, expect, test } from "vitest";
import { pairedLine } from "../src/paired.ts";

describe("sim-paired-line-decimals", () => {
  test("sim-paired-line-decimals", () => {
    expect(pairedLine([1, 2], [2, 4], 2.5)).toContain("diff/seed"); expect(pairedLine([1, 2], [2, 4], Number.NaN)).toContain("diff/seed"); expect(pairedLine([1, 2], [2, 4], -1)).toContain("diff/seed");
    expect(pairedLine([1, 2], [2, 4])).toContain("diff/seed [1, 2]");
  });
});
