import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

describe("eng-judge-why-memberwhy", () => {
  test("eng-judge-why-memberwhy", () => {
    const dims = { fit: 4, mutual_value: 4, capacity_realism: 4, timing: 4, social_comfort: 4, red_flags: 2, certainty: 4 };
    const v = parseVerdict({ ...dims, dealbreaker: false, reasoning: "fits", verdict: "yes", match_probability: 0.8, memberWhy: { P1: "hi" } }, { P1: "m1" });
    expect(v.why).toEqual({ m1: "hi" });
    const v2 = parseVerdict({ ...dims, dealbreaker: false, reasoning: "fits", verdict: "yes", match_probability: 0.8, why: "fits", memberWhy: { P1: "hi" } }, { P1: "m1" });
    expect(v2.why).toEqual({ m1: "hi" });
    const v3 = parseVerdict({ ...dims, dealbreaker: false, reasoning: "fits", verdict: "yes", match_probability: 0.8, why: { P1: "hi" }, memberWhy: { P1: "hi", P2: "yo" } }, { P1: "m1", P2: "m2" });
    expect(v3.why).toEqual({ m1: "hi", m2: "yo" });
    const v4 = parseVerdict({ ...dims, dealbreaker: false, reasoning: "fits", verdict: "yes", match_probability: 0.8, why: {}, memberWhy: { P1: "hi", P2: "yo" } }, { P1: "m1", P2: "m2" });
    expect(v4.why).toEqual({ m1: "hi", m2: "yo" });
  });
});
