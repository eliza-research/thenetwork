import { describe, expect, test } from "vitest";
import { parseDeepVerdict } from "../src/judgeDeep.ts";

describe("deep-thank-padded", () => {
  test("deep-thank-padded", () => {
    const raw = { steelman_for: "a", steelman_against: "b", reasoning: "c", verdict: "yes", match_probability: 0.5, rubric: Object.fromEntries(["mutual_benefit","reciprocity","intent_timing","logistics","stage_fit","values_energy","novelty","evidence_quality","risk_safety"].map(k => [k, 3])), would_thank_us: { P1: " yes ", P2: "No" } };
    expect(parseDeepVerdict(raw, ["P1", "P2"]).wouldThankUs).toEqual({ P1: "yes", P2: "no" });
  });
});
