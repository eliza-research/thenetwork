import { describe, expect, test } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";

describe("eng-screen-memberwhy-camel", () => {
  test("eng-screen-memberwhy-camel", () => {
    const v = parseScreenVerdict({ reasoning: "fits", verdict: "yes", match_probability: 0.8, dealbreaker: false, accept_probability: { P1: 0.9 }, memberWhy: "you both like hiking" }, ["P1"]);
    expect(v.memberWhy).toBe("you both like hiking");
  });
});
