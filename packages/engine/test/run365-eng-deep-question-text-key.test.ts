import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("eng-deep-question-text-key", () => {
  test("eng-deep-question-text-key", () => {
    const base = { steelman_for: "for", steelman_against: "against", reasoning: "fits", verdict: "yes", match_probability: 0.8, rubric: { mutual_benefit: 4, reciprocity: 4, intent_timing: 4, logistics: 4, stage_fit: 4, values_energy: 4, novelty: 4, evidence_quality: 4, risk_safety: 4 }, member_why: { P1: "hi" } };
    const v = parseDeepVerdict({ ...base, question_to_ask: { ref: "P1", text: "Do you hike?" } }, ["P1"]);
    expect(v.question?.question).toBe("Do you hike?");
    const mixed = parseDeepVerdict({ ...base, question_to_ask: { ref: "P1", question: "", text: "Do you hike?" } }, ["P1"]);
    expect(mixed.question?.question).toBe("Do you hike?");
    const typed = parseDeepVerdict({ ...base, question_to_ask: { ref: "P1", question: 42, text: "Do you hike?" } }, ["P1"]);
    expect(typed.question?.question).toBe("Do you hike?");
  });
});
