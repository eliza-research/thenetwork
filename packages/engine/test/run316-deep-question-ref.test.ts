import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("deep-question-ref", () => {
  test("deep-question-ref", () => {
    const raw = { steelman_for: "a", steelman_against: "b", reasoning: "c", verdict: "insufficient_information", match_probability: 0.5, rubric: Object.fromEntries(["mutual_benefit","reciprocity","intent_timing","logistics","stage_fit","values_energy","novelty","evidence_quality","risk_safety"].map(k => [k, 3])), question_to_ask: { ref: "P99", question: "When?" } };
    expect(parseDeepVerdict(raw, ["P1", "P2"]).question).toBeUndefined();
  });
});
