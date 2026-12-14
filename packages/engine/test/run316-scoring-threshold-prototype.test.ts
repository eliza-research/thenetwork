import { describe, expect, test } from "vitest";
import { thresholdFor } from "../src/scoring.ts";

describe("scoring-threshold-prototype", () => {
  test("scoring-threshold-prototype", () => {
    const w = { cfg: { thresholds: { byState: { normal: 0.5, open: 0.5 }, useByGenerator: true, byGenerator: {}, byCategory: {} } }, get: () => ({ m: { state: "normal" } }) } as never;
    expect(thresholdFor(w, { participants: ["a"], generator: "toString", category: "social" } as never)).toBe(0.5);
  });
});
