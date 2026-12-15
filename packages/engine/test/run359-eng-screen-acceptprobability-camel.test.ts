import { describe, expect, test } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";

describe("eng-screen-acceptprobability-camel", () => {
  test("eng-screen-acceptprobability-camel", () => {
    const v = parseScreenVerdict({ reasoning: "fits", verdict: "yes", match_probability: 0.8, dealbreaker: false, acceptProbability: { P1: 0.9 }, member_why: "hi" }, ["P1"]);
    expect(v.acceptProbability).toEqual({ P1: 0.9 });
  });
});
