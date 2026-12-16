import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";
import { applyCorrection, readBack } from "../src/packs/dating/onboard.ts";

describe("dating onboarding read-back decade age-range correction", () => {
  const profile = () => extractSlopProfile([
    "I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles, something casual.",
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile();
    expect(readBack(p)).toContain("25-35");
    const answered = applyCorrection(p, "yes");
    expect(answered.ageRange?.value).toEqual([25, 35]);
    expect(answered.confirmed).toBe(true);
    expect(answered.matchable).toBe(true);
  });

  it("reads an affirmed word-decade range correction instead of confirming the old range", () => {
    const answered = applyCorrection(profile(), "yes, late twenties to mid thirties");
    expect(answered.ageRange?.value).toEqual([26, 36]);
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("reads an affirmed single-decade and decade-pair correction with optional polite suffixes", () => {
    const pair = applyCorrection(profile(), "yes, early to mid thirties");
    expect(pair.ageRange?.value).toEqual([30, 36]);
    expect(pair.confirmed).toBe(false);
    expect(pair.matchable).toBe(false);

    const single = applyCorrection(profile(), "yeah, thirties instead");
    expect(single.ageRange?.value).toEqual([30, 39]);
    expect(single.confirmed).toBe(false);
    expect(single.matchable).toBe(false);

    const numericDecade = applyCorrection(profile(), "yes, 28 to early 30s");
    expect(numericDecade.ageRange?.value).toEqual([28, 33]);
    expect(numericDecade.confirmed).toBe(false);
    expect(numericDecade.matchable).toBe(false);
  });

  it("ignores self-decade statements, non-age decade mentions, and answers to other questions", () => {
    const p = profile();
    expect(applyCorrection(p, "yes, in my thirties").ageRange?.value).toEqual([25, 35]);
    expect(applyCorrection(p, "yes, thirties music").ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "yes, late twenties to mid thirties", asked: "seeks" }], p).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "yes, thirties", asked: "distance" }], p).ageRange?.value).toEqual([25, 35]);
  });
});

describe("dating onboarding post-number exact ages, bare within-years bounds, and negated decades", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads a post-number exact age as the single age it states", () => {
    expect(extractSlopProfile(["looking for men 30 only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men thirty only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men 30 years old only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men 30 only but no older than 40"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men someone who is 30 only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["I'm 30 only"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men 30 only miles"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men not 30 only"]).ageRange?.value).toBeUndefined();
  });

  it("reads a bare within-years reply as the relative bound it states, never a time span", () => {
    expect(extractSlopProfile([base + "within 5 years" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "within five years" + tail]).ageRange?.value).toEqual([25, 35]);
    const p = extractSlopProfile([base + "25-35" + tail]);
    expect(extractSlopProfile([{ text: "within 3 years", asked: "ageRange" }], p).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile(["I'll move within 5 years"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "within 5 years from now" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one should ever be within 5 years" + tail]).ageRange?.value).toBeUndefined();
  });

  it("never reads a negated decade as the range it excludes", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "no one should ever be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody is allowed to be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "should not ever be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not ever in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "should never ever be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody should ever be in their late 20s to mid 30s" + tail]).ageRange?.value).toBeUndefined();
  });
});
