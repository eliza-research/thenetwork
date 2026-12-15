import { describe, expect, test } from "vitest";
import { bodyTerm } from "../src/apps/slop/bodyType.ts";

describe("sim-bodyterm-weight-nonfinite", () => {
  test("sim-bodyterm-weight-nonfinite", () => {
    { expect(bodyTerm("a" as never, "b" as never, { prefShare: 1, weight: Number.NaN, statedShare: 0, raterAccuracy: 1 })).toBe(0); }
    { expect(Math.abs(bodyTerm("a" as never, "b" as never, { prefShare: 1, weight: 0.6, statedShare: 0, raterAccuracy: 1 }))).toBe(0.6); }
  });
});
