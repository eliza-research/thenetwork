import { describe, expect, test } from "vitest";
import { extractiveGroupDrag } from "../src/strata-shared.ts";

describe("sim-strata-extractive-negative-penalty", () => {
  test("sim-strata-extractive-negative-penalty", () => {
    { expect(extractiveGroupDrag(0.1, 0.9, 4, 0.65, 0.45, -0.18)).toBe(0); }
    { expect(extractiveGroupDrag(0.1, 0.9, 4)).toBe(0.18); expect(extractiveGroupDrag(0.9, 0.9, 4)).toBe(0); }
  });
});
