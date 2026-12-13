import { describe, expect, it } from "vitest";
import { consentOf, parseProbeReply, probeCounterTimeDecision } from "../src/classify.ts";

describe("positive adjectives in consent replies", () => {
  it.each(["Excellent!", "Fantastic!", "Wonderful!", "Lovely!", "Brilliant!", "sounds brilliant", "Perfect!"])(
    "accepts the complete reply %j",
    body => expect(consentOf(body).answer).toBe("yes"),
  );

  it.each([
    "They have an excellent profile.",
    "Fantastic coffee at that place.",
    "I met a wonderful person.",
    "The music sounds brilliant.",
    "Lovely, the weather is warming up.",
    "Excellent?",
  ])("does not infer consent from %j", body => {
    expect(consentOf(body).answer).toBe("unclear");
    expect(parseProbeReply(body).answer).toBe("unclear");
  });

  it("does not treat praise before a counter as separate assent", () => {
    const options = [
      { key: "a", start: Date.UTC(2026, 9, 10, 23), end: Date.UTC(2026, 9, 11, 1), label: "Saturday 7pm" },
      { key: "b", start: Date.UTC(2026, 9, 11, 23), end: Date.UTC(2026, 9, 12, 1), label: "Sunday 7pm" },
    ];
    const body = "They have an excellent profile. How about another day?";
    const reply = parseProbeReply(body, options);
    expect(probeCounterTimeDecision(body, options, reply)).toBe("clarify");
  });
});
