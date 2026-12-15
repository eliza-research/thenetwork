import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("eng-reply-text-camel-key", () => {
  test("eng-reply-text-camel-key", () => {
    const base = { steelmanFor: "for", steelmanAgainst: "against", reasoning: "fits", verdict: "yes", match_probability: 0.8, rubric: { mutual_benefit: 4, reciprocity: 4, intent_timing: 4, logistics: 4, stage_fit: 4, values_energy: 4, novelty: 4, evidence_quality: 4, risk_safety: 4 }, member_why: { P1: "hi" } };
    const v = parseDeepVerdict(base, ["P1"]);
    expect(v.steelmanFor).toBe("for");
    expect(v.steelmanAgainst).toBe("against");
    expect(v.reasoningFirst).toBe(true);
  });
});
