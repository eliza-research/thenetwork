import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";
import { applyCorrection, readBack } from "../src/packs/dating/onboard.ts";

describe("dating onboarding read-back gender correction", () => {
  const profile = () => extractSlopProfile([
    "I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles, something casual.",
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile();
    expect(readBack(p)).toContain("you're a woman");
    const answered = applyCorrection(p, "yes");
    expect(answered.gender?.value).toBe("woman");
    expect(answered.confirmed).toBe(true);
    expect(answered.matchable).toBe(true);
  });

  it("does not confirm when the answer corrects the gender to nonbinary", () => {
    const p = profile();
    expect(p.gender?.value).toBe("woman");
    expect(readBack(p)).toContain("you're a woman");
    const answered = applyCorrection(p, "yes, nonbinary");
    expect(answered.gender?.value).toBe("nonbinary");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("does not confirm when the answer corrects the gender to a man", () => {
    const answered = applyCorrection(profile(), "yes, a man");
    expect(answered.gender?.value).toBe("man");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("keeps the gender when the phrase answers another question", () => {
    const p = profile();
    expect(extractSlopProfile([{ text: "yes, a man", asked: "seeks" }], p).gender?.value).toBe("woman");
    expect(extractSlopProfile([{ text: "yes, nonbinary", asked: "distance" }], p).gender?.value).toBe("woman");
    expect(extractSlopProfile([{ text: "yes, a man", asked: "ageRange" }], p).gender?.value).toBe("woman");
  });

  it("keeps the gender on a vocative affirmation", () => {
    for (const text of ["yeah man", "yes man", "yep dude", "yeah boy", "yeah, man", "yes, man", "yep, dude", "yeah, boy"]) {
      const answered = applyCorrection(profile(), text);
      expect(answered.gender?.value).toBe("woman");
      expect(answered.confirmed).toBe(true);
      expect(answered.matchable).toBe(true);
    }
    const p = extractSlopProfile([
      "I'm a man, 30, zip 11211, looking for men 25-35, within 10 miles, something casual.",
    ]);
    for (const text of ["yes girl", "yes lady", "yes, girl", "yes, lady", "yeah, girl", "yes, woman"]) {
      const answered = applyCorrection(p, text);
      expect(answered.gender?.value).toBe("man");
      expect(answered.confirmed).toBe(true);
      expect(answered.matchable).toBe(true);
    }
  });

  it("requires a separator after the affirmation word in vocative corrections", () => {
    for (const text of ["yesman instead", "yesa man", "yeskind man"]) {
      const answered = applyCorrection(profile(), text);
      expect(answered.gender?.value).toBe("woman");
    }
  });

  it("keeps the gender on a plural seek phrase and an incidental mention", () => {
    const p = extractSlopProfile([
      "I'm a man, 30, zip 11211, looking for men 25-35, within 10 miles, something casual.",
    ]);
    expect(applyCorrection(p, "yes, women").gender?.value).toBe("man");
    expect(applyCorrection(profile(), "yes, a man walked by earlier").gender?.value).toBe("woman");
  });
});
