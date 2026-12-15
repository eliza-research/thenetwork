import { describe, expect, test } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";

describe("eng-screen-dealbreakerreason-camel", () => {
  test("eng-screen-dealbreakerreason-camel", () => {
    const v = parseScreenVerdict({ reasoning: "fits", verdict: "no", match_probability: 0.2, dealbreaker: true, dealbreakerReason: "smokes", accept_probability: { P1: 0.1 }, member_why: "hi" }, ["P1"]);
    expect(v.dealbreakerReason).toBe("smokes");
  });
});
