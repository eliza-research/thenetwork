import { describe, expect, it } from "vitest";
import { emptyOnboarding, extractLoveProfile } from "../../engine/src/packs/love/index.ts";
import { readBackProblems } from "../blocks/onboard.ts";

describe("onboard block readBackProblems hardening", () => {
  it("checks evidence for every interest and dealbreaker item, not only index 0", () => {
    const msgs = ["I'm a 29-year-old woman looking for men in 11211, love climbing and no smokers."];
    const p = extractLoveProfile(msgs.map(text => ({ text })), emptyOnboarding());
    expect(readBackProblems(p, msgs)).toEqual([]);

    const withUnbackedInterest = {
      ...p,
      interests: [
        ...p.interests,
        {
          value: "sailing",
          confidence: 0.9,
          source: "rules" as const,
          evidence: { text: "invented quote not in messages", turn: 0, start: 0, end: 0 },
        },
      ],
    };
    const probs = readBackProblems(withUnbackedInterest, msgs);
    expect(probs.some(x => x.startsWith("no evidence interests:"))).toBe(true);
  });
});
