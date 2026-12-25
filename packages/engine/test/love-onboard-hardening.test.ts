import { describe, expect, it } from "vitest";
import { extractLoveProfile, type LoveOnboarding } from "../src/packs/love/extract.ts";
import {
  applyCorrection,
  LOVE_ONBOARD_QUESTIONS,
  markAsked,
  nextOnboardingPrompt,
  nextQuestion,
  READBACK_FIELDS,
  readBackFacts,
} from "../src/packs/love/onboard.ts";

function baseProfile(): LoveOnboarding {
  return extractLoveProfile([
    { text: "I am a 29 year old woman looking for men, 26-34, within 5 miles of Brooklyn, long term, coffee and books, no smokers" },
  ]);
}

describe("love onboarding hardening", () => {
  it("uses own-property lookups and deduplicates seeks/dealbreakers in readBackFacts", () => {
    const p = baseProfile();
    const f = <T,>(value: T) => ({ value, confidence: 0.9, evidence: { turn: 0, start: 0, end: 4, text: "test" }, source: "rules" as const });
    const corrupted: LoveOnboarding = {
      ...p,
      seeks: f(["woman", "woman", "woman"] as unknown as ("woman" | "man" | "nonbinary")[]),
      interests: [
        f("constructor"),
        f("books"),
      ],
      distance: f({ mode: "multi" as const, markets: ["nyc", "toString" as never, "nyc"] as ("sf" | "nyc" | "la" | "chicago" | "miami")[], miles: Number.NaN }),
      dealbreakers: [
        f("smoker" as const),
        f("smoker" as const),
        f("constructor" as never),
      ],
      ageRange: f([40, 20] as [number, number]),
    };

    const facts = readBackFacts(corrupted);
    const seeksFact = facts.find(f => f.field === "seeks");
    expect(seeksFact?.text).toBe("looking for women");
    const distFact = facts.find(f => f.field === "distance");
    expect(distFact?.text).toBe("dating in NYC and toString");
    const intFact = facts.find(f => f.field === "interests");
    expect(intFact?.text).toContain("constructor");
    expect(intFact?.text).not.toContain("native code");
    const dbFact = facts.find(f => f.field === "dealbreakers");
    expect(dbFact?.text).toBe("dealbreakers: smoking");
    expect(facts.find(f => f.field === "ageRange")).toBeUndefined();
  });

  it("ignores non-finite or prototype askCounts and prevents prototype-key pollution in markAsked", () => {
    const p: LoveOnboarding = {
      ...extractLoveProfile([]),
      askCounts: { love_age: Number.NaN, love_gender: -5 },
    };

    const q = nextQuestion(p);
    expect(q?.reason).toBe("love_age");
    const asked = markAsked(p, "__proto__");
    expect(Object.hasOwn(asked.askCounts, "__proto__")).toBe(false);
    const askedAge = markAsked(p, "love_age");
    expect(askedAge.askCounts.love_age).toBe(1);
    const prompt = nextOnboardingPrompt(p, null as unknown as string[]);
    expect(prompt).toBeDefined();
  });

  it("handles non-string text safely in applyCorrection and freezes exported constants", () => {
    const p = baseProfile();
    const res = applyCorrection(p, null as unknown as string);
    expect(res).toBeDefined();
    expect(Object.isFrozen(READBACK_FIELDS)).toBe(true);
    expect(Object.isFrozen(LOVE_ONBOARD_QUESTIONS)).toBe(true);
    for (const q of Object.values(LOVE_ONBOARD_QUESTIONS)) {
      expect(Object.isFrozen(q)).toBe(true);
    }
  });
});
