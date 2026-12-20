import { describe, expect, test } from "vitest";
import { parseScreenVerdict } from "../src/judgeScreen.ts";

const raw = (extra: Record<string, unknown>) => ({
  reasoning: "Shared interests and timing.",
  verdict: "yes",
  match_probability: 0.8,
  dealbreaker: false,
  accept_probability: { P1: 0.9, P2: 0.7 },
  ...extra,
});

describe("screen member why", () => {
  test("a blank member_why falls back to why", () => {
    expect(parseScreenVerdict(raw({ member_why: "  ", why: "Shared interests." }), ["P1", "P2"]).memberWhy).toBe("Shared interests.");
    expect(parseScreenVerdict(raw({ member_why: 42, why: "Shared interests." }), ["P1", "P2"]).memberWhy).toBe("Shared interests.");
  });
  test("a real member_why still wins", () => {
    expect(parseScreenVerdict(raw({ member_why: "You both climb.", why: "Other." }), ["P1", "P2"]).memberWhy).toBe("You both climb.");
  });
});
