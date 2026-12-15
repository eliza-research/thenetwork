import { describe, expect, test } from "vitest";
import { extractiveGroupDrag } from "../src/strata-shared.ts";

describe("sim-strata-extractive-invalid-threshold", () => {
  test("sim-strata-extractive-invalid-threshold", () => {
    { expect(extractiveGroupDrag(0.1, 0.7, 3, NaN, NaN, 0.18)).toBe(0.18); }
    { expect(extractiveGroupDrag(0.1, 0.7, 3)).toBe(0.18); expect(extractiveGroupDrag(0.1, 0.5, 3)).toBe(0); expect(extractiveGroupDrag(0.9, 0.7, 3)).toBe(0); }
  });
});
