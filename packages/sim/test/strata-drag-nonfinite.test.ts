import { describe, expect, test } from "vitest";
import { extractiveGroupDrag } from "../src/strata-shared.ts";

describe("extractiveGroupDrag", () => {
  test("an ordinary extractive group still drags", () => {
    expect(extractiveGroupDrag(0.2, 0.9, 4)).toBe(0.18);
    expect(extractiveGroupDrag(0.2, 0.5, 4)).toBe(0);
    expect(extractiveGroupDrag(0.2, 0.9, 2)).toBe(0);
  });

  test("a non-finite reading or penalty is no drag, never NaN", () => {
    expect(extractiveGroupDrag(0.2, 0.9, 4, 0.65, 0.45, Number.NaN)).toBe(0);
    expect(extractiveGroupDrag(0.2, Number.POSITIVE_INFINITY, 4)).toBe(0);
    expect(extractiveGroupDrag(Number.NaN, 0.9, 4)).toBe(0);
    expect(extractiveGroupDrag(0.2, 0.9, 4, 0.65, 0.45, -0.18)).toBe(0);
  });
});
