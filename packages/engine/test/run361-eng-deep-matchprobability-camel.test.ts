import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("eng-deep-matchprobability-camel", () => {
  test("eng-deep-matchprobability-camel", () => {
    const base = { steelman_for: "for", steelman_against: "against", reasoning: "fits", verdict: "yes", matchProbability: 0.8, rubric: { mutual_benefit: 4, reciprocity: 4, intent_timing: 4, logistics: 4, stage_fit: 4, values_energy: 4, novelty: 4, evidence_quality: 4, risk_safety: 4 }, member_why: { P1: "hi" } };
    const v = parseDeepVerdict(base, ["P1"]);
    expect(v.matchProbability).toBe(0.8);
  });
});
