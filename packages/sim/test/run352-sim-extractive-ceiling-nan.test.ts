import { describe, expect, test } from "vitest";
import { extractiveGroupDrag } from "../src/strata-shared.ts";

describe("sim-extractive-ceiling-nan", () => {
  test("sim-extractive-ceiling-nan", () => {
    { expect(extractiveGroupDrag(0.2, 0.9, 4, 0.65, Number.NaN)).toBe(0.18); expect(extractiveGroupDrag(0.9, 0.9, 4, 0.65, Number.NaN)).toBe(0); }
    { expect(extractiveGroupDrag(0.2, 0.9, 4)).toBe(0.18); expect(extractiveGroupDrag(0.2, 0.1, 4)).toBe(0); }
  });
});
