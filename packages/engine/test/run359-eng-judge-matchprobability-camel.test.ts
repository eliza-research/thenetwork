import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

describe("eng-judge-matchprobability-camel", () => {
  test("eng-judge-matchprobability-camel", () => {
    const dims = { fit: 4, mutual_value: 4, capacity_realism: 4, timing: 4, social_comfort: 4, red_flags: 2, certainty: 4 };
    const v = parseVerdict({ ...dims, dealbreaker: false, reasoning: "fits", verdict: "yes", matchProbability: 0.8, why: { P1: "hi" } }, { P1: "m1" });
    expect(v.matchProbability).toBe(0.8);
  });
});
