import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("eng-deep-questiontoask-camel", () => {
  test("eng-deep-questiontoask-camel", () => {
    const base = { steelman_for: "for", steelman_against: "against", reasoning: "fits", verdict: "yes", match_probability: 0.8, rubric: { mutual_benefit: 4, reciprocity: 4, intent_timing: 4, logistics: 4, stage_fit: 4, values_energy: 4, novelty: 4, evidence_quality: 4, risk_safety: 4 }, member_why: { P1: "hi" } };
    const v = parseDeepVerdict({ ...base, questionToAsk: { ref: "P1", question: "Free Saturday?" } }, ["P1"]);
    expect(v.question).toEqual({ ref: "P1", question: "Free Saturday?" });
  });
});
