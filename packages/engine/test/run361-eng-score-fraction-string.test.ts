import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

describe("eng-score-fraction-string", () => {
  test("eng-score-fraction-string", () => {
    const dims = { fit: 4, mutual_value: "4/5", capacity_realism: 4, timing: 4, social_comfort: 4, red_flags: 2, certainty: 4 };
    const v = parseVerdict({ ...dims, dealbreaker: false, reasoning: "fits", verdict: "yes", match_probability: 0.8, why: { P1: "hi" } }, { P1: "m1" });
    expect(v.mutualValue).toBe(0.75);
  });
});
