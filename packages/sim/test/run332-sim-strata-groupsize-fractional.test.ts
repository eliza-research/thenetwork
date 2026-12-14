import { describe, expect, test } from "vitest";
import { extractiveGroupDrag } from "../src/strata-shared.ts";

describe("sim-strata-groupsize-fractional", () => {
  test("sim-strata-groupsize-fractional", () => {
    expect(extractiveGroupDrag(0.1, 0.9, 3.5)).toBe(0); expect(extractiveGroupDrag(0.1, 0.9, Number.NaN)).toBe(0);
    expect(extractiveGroupDrag(0.1, 0.9, 3)).toBe(0.18); expect(extractiveGroupDrag(0.1, 0.9, 2)).toBe(0);
  });
});
