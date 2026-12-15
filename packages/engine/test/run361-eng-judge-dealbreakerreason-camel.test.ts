import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

describe("eng-judge-dealbreakerreason-camel", () => {
  test("eng-judge-dealbreakerreason-camel", () => {
    const dims = { fit: 4, mutual_value: 4, capacity_realism: 4, timing: 4, social_comfort: 4, red_flags: 2, certainty: 4 };
    const v = parseVerdict({ ...dims, dealbreaker: true, dealbreakerReason: "smokes", reasoning: "fits", verdict: "no", match_probability: 0.2, why: { P1: "hi" } }, { P1: "m1" });
    expect(v.dealbreakerReason).toBe("smokes");
  });
});
