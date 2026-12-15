import { describe, expect, test } from "vitest";
import { pairedLine } from "../src/paired.ts";

describe("sim-pairedline-decimals-invalid", () => {
  test("sim-pairedline-decimals-invalid", () => {
    { expect(pairedLine([1, 2], [2, 4], 101)).toContain("mean 1.5"); expect(pairedLine([1, 2], [2, 4], Number.NaN)).toContain("mean 1.500"); expect(pairedLine([1, 2], [2, 4], -1)).toContain("mean 2"); }
    { expect(pairedLine([1, 2], [2, 4])).toContain("mean 1.500"); }
  });
});
