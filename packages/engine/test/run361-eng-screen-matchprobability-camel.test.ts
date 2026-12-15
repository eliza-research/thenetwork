import { describe, expect, test } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";

describe("eng-screen-matchprobability-camel", () => {
  test("eng-screen-matchprobability-camel", () => {
    const raw = { reasoning: "fits", verdict: "yes", matchProbability: 0.8, dealbreaker: false, accept_probability: { P1: 0.9 }, member_why: "hi" };
    const v = parseScreenVerdict(raw, ["P1"]);
    expect(v.matchProbability).toBe(0.8);
  });
});
