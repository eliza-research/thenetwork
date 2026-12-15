import { describe, expect, test } from "vitest";
import { paired } from "../src/paired.ts";

describe("sim-paired-empty", () => {
  test("sim-paired-empty", () => {
    { const p = paired([], []); expect(p.n).toBe(0); expect(Number.isNaN(p.diff)).toBe(true); expect(Number.isNaN(p.meanA)).toBe(true); }
    { const p = paired([1, 2], [2, 4]); expect(p.diff).toBe(1.5); expect(p.meanA).toBe(1.5); }
  });
});
