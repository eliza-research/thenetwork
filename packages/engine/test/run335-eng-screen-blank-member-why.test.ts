import { describe, expect, test } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";

describe("eng-screen-blank-member-why", () => {
  test("eng-screen-blank-member-why", () => {
    const raw = { reasoning: "fits", verdict: "yes", match_probability: 0.5, dealbreaker: false, accept_probability: { P1: 0.5 }, member_why: "  ", why: "You both like chess." };
    expect(parseScreenVerdict(raw, ["P1"]).memberWhy).toBe("You both like chess.");
    expect(parseScreenVerdict({ ...raw, member_why: "Shared chess nights." }, ["P1"]).memberWhy).toBe("Shared chess nights.");
  });
});
