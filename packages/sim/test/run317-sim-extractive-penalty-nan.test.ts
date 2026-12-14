import { describe, expect, test } from "vitest";
import { extractiveGroupDrag } from "../src/strata-shared.ts";

describe("sim-extractive-penalty-nan", () => {
  test("sim-extractive-penalty-nan", () => {
    expect(extractiveGroupDrag(0.1, 0.9, 4, 0.65, 0.45, Number.NaN)).toBe(0);
    expect(extractiveGroupDrag(0.1, 0.9, 4)).toBe(0.18);
  });
});
