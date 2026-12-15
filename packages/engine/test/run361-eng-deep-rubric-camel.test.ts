import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("eng-deep-rubric-camel", () => {
  test("eng-deep-rubric-camel", () => {
    const base = { steelman_for: "for", steelman_against: "against", reasoning: "fits", verdict: "yes", match_probability: 0.8, rubric: { mutualBenefit: 5, reciprocity: 4, intentTiming: 4, logistics: 4, stageFit: 4, valuesEnergy: 4, novelty: 4, evidenceQuality: 4, riskSafety: 4 }, member_why: { P1: "hi" } };
    const v = parseDeepVerdict(base, ["P1"]);
    expect(v.rubric.mutual_benefit).toBe(5);
    expect(v.rubric.risk_safety).toBe(4);
  });
});
