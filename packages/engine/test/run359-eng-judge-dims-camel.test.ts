import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

describe("eng-judge-dims-camel", () => {
  test("eng-judge-dims-camel", () => {
    const v = parseVerdict({ fit: 4, mutualValue: 5, capacityRealism: 4, timing: 4, socialComfort: 4, redFlags: 2, certainty: 4, dealbreaker: false, reasoning: "fits", verdict: "yes", match_probability: 0.8, why: { P1: "hi" } }, { P1: "m1" });
    expect(v.mutualValue).toBe(1);
    expect(v.socialComfort).toBe(0.75);
  });
});
