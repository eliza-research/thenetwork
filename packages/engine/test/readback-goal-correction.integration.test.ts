import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";
import { applyCorrection, readBack } from "../src/packs/dating/onboard.ts";

describe("dating onboarding read-back goal correction", () => {
  const profile = (goal = "something casual") => extractSlopProfile([
    `I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles, ${goal}.`,
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile();
    expect(readBack(p)).toContain("something casual");
    const answered = applyCorrection(p, "yes");
    expect(answered.goal?.value).toBe("casual");
    expect(answered.confirmed).toBe(true);
  });

  it("does not confirm when the answer changes the goal to long-term", () => {
    const p = profile();
    expect(p.goal?.value).toBe("casual");
    expect(readBack(p)).toContain("something casual");
    const answered = applyCorrection(p, "yes, something long-term");
    expect(answered.goal?.value).toBe("long_term");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("reads affirmed long-term corrections with polite suffixes and multi-field clauses", () => {
    for (const reply of [
      "yes, something long-term instead",
      "yes, something long-term please",
      "yes, something long-term, thanks",
      "yes, something long-term, no smokers",
      "yes, serious relationship with someone kind",
    ]) {
      const answered = applyCorrection(profile(), reply);
      expect(answered.goal?.value, reply).toBe("long_term");
      expect(answered.confirmed, reply).toBe(false);
      expect(answered.matchable, reply).toBe(false);
    }
  });

  it("preserves bare sentence-start long-term extraction with trailing clauses", () => {
    for (const text of [
      "something long-term, no smokers",
      "serious relationship only",
      "long-term dating, coffee",
    ]) {
      expect(extractSlopProfile([text]).goal?.value, text).toBe("long_term");
    }
  });

  it("does not confirm when the answer changes the goal to unsure", () => {
    for (const reply of ["yes, see where it goes", "yes, go with the flow"]) {
      const answered = applyCorrection(profile(), reply);
      expect(answered.goal?.value, reply).toBe("unsure");
      expect(answered.confirmed, reply).toBe(false);
      expect(answered.matchable, reply).toBe(false);
    }
  });

  it("keeps the goal when an unsure phrase answers another question", () => {
    const p = profile();
    expect(extractSlopProfile([{ text: "yes, open to either", asked: "seeks" }], p).goal?.value).toBe("casual");
    expect(extractSlopProfile([{ text: "yes, open to anything", asked: "distance" }], p).goal?.value).toBe("casual");
    expect(extractSlopProfile([{ text: "yes, either way", asked: "ageRange" }], p).goal?.value).toBe("casual");
    expect(extractSlopProfile([{ text: "yes, open to anything", asked: "interests" }], p).goal?.value).toBe("casual");
  });

  it("keeps the goal when generic or field-scoped unsure phrases appear outside goal questions", () => {
    expect(applyCorrection(profile(), "yes, open to anything on distance").goal?.value).toBe("casual");
    expect(applyCorrection(profile(), "yes, open to anything for activities").goal?.value).toBe("casual");
    expect(applyCorrection(profile(), "yes, see where it goes for activities").goal?.value).toBe("casual");
    expect(applyCorrection(profile("something long-term"), "yes, either way").goal?.value).toBe("long_term");
    expect(applyCorrection(profile("something long-term"), "yes, open to anything").goal?.value).toBe("long_term");
  });

  it("keeps the goal on incidental long-term mentions and trailing non-start matches", () => {
    expect(applyCorrection(profile(), "yes, long-term lease though").goal?.value).toBe("casual");
    expect(applyCorrection(profile(), "yes, long-term lease, life partner").goal?.value).toBe("casual");
  });
});
