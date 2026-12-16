import { describe, expect, test } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";

describe("eng-bool-string-dealbreaker", () => {
  test("eng-bool-string-dealbreaker", () => {
    const v = parseScreenVerdict({ reasoning: "fits", verdict: "yes", match_probability: 0.8, dealbreaker: "false", accept_probability: { P1: 0.9 }, member_why: "hi" }, ["P1"]);
    expect(v.dealbreaker).toBe(false);
  });
});
