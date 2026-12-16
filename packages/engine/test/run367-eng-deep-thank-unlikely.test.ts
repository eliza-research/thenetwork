import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("eng-deep-thank-unlikely", () => {
  test("eng-deep-thank-unlikely", () => {
    const base = { steelman_for: "for", steelman_against: "against", reasoning: "fits", verdict: "yes", match_probability: 0.8, rubric: { mutual_benefit: 4, reciprocity: 4, intent_timing: 4, logistics: 4, stage_fit: 4, values_energy: 4, novelty: 4, evidence_quality: 4, risk_safety: 4 }, member_why: { P1: "hi" } };
    expect(parseDeepVerdict({ ...base, would_thank_us: { P1: "unlikely" } }, ["P1"]).wouldThankUs.P1).toBe("no");
    expect(parseDeepVerdict({ ...base, would_thank_us: { P1: "maybe" } }, ["P1"]).wouldThankUs.P1).toBe("unsure");
  });
});
