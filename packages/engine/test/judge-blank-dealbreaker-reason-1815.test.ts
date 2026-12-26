import { describe, expect, test } from "vitest";
import { parseVerdict } from "../src/judge.ts";

const raw = (extra: Record<string, unknown>) => ({
  reasoning: "Shared interests and timing.",
  fit: 4, mutual_value: 4, capacity_realism: 4, timing: 4, social_comfort: 4, red_flags: 1, certainty: 4,
  dealbreaker: false, verdict: "yes", match_probability: 0.8,
  why: { P1: "You both climb.", P2: "You both climb." },
  ...extra,
});

describe("judge dealbreaker reason", () => {
  test("a blank dealbreaker_reason reads as no reason", () => {
    expect(parseVerdict(raw({ dealbreaker_reason: "" }), { P1: "a", P2: "b" }).dealbreakerReason).toBeUndefined();
    expect(parseVerdict(raw({ dealbreaker_reason: "  " }), { P1: "a", P2: "b" }).dealbreakerReason).toBeUndefined();
  });
  test("a real reason is kept, trimmed", () => {
    expect(parseVerdict(raw({ dealbreaker_reason: "  safety cue  " }), { P1: "a", P2: "b" }).dealbreakerReason).toBe("safety cue");
  });
});
