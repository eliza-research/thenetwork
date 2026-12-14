import { describe, expect, test } from "vitest";
import { provenanceWeight } from "../src/world.ts";

const facet = (confidence: number, provenance = "said") => ({ confidence, provenance }) as never;

describe("provenanceWeight confidence bounds", () => {
  test("a NaN confidence weighs like no confidence instead of poisoning scores", () => {
    expect(provenanceWeight(facet(NaN))).toBeCloseTo(0.6, 10);
    expect(provenanceWeight(facet(NaN, "connected_source"))).toBeCloseTo(0.57, 10);
  });
  test("finite confidences keep their clamped weights", () => {
    expect(provenanceWeight(facet(1))).toBeCloseTo(1, 10);
    expect(provenanceWeight(facet(0))).toBeCloseTo(0.6, 10);
    expect(provenanceWeight(facet(2))).toBeCloseTo(1, 10);
    expect(provenanceWeight(facet(-1))).toBeCloseTo(0.6, 10);
    expect(provenanceWeight(facet(Infinity))).toBeCloseTo(1, 10);
  });
});
