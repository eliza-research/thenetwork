import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

describe("judge-dealbreaker-reason-cap", () => {
  test("judge-dealbreaker-reason-cap", () => {
    const raw = { fit: 3, mutual_value: 3, capacity_realism: 3, timing: 3, social_comfort: 3, red_flags: 3, certainty: 3, dealbreaker: true, dealbreaker_reason: "  " + "x".repeat(500) + "  ", reasoning: "r", verdict: "no", match_probability: 0.5 };
    expect(parseVerdict(raw, {}).dealbreakerReason).toHaveLength(300);
  });
});
