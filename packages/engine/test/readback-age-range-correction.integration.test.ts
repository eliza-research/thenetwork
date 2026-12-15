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

describe("dating onboarding possessive-negated, abbreviated-exact, and few-years age bounds", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads an abbreviated-unit post-number exact age as the single age it states", () => {
    expect(extractSlopProfile(["looking for men 30 yrs old only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men thirty yrs old only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men 30 years-old only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men 30 y/o only"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men 30 yrs old only but no older than 40"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["I'm 30 yrs old only"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men 30 yrs old only miles"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men not 30 yrs old only"]).ageRange?.value).toBeUndefined();
  });

  it("reads a few/couple years as the relative bound it states, never a time span", () => {
    expect(extractSlopProfile([base + "within a few years" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "within a couple of years" + tail]).ageRange?.value).toEqual([28, 32]);
    expect(extractSlopProfile([base + "a few years of my age" + tail]).ageRange?.value).toEqual([27, 33]);
    const p = extractSlopProfile([base + "25-35" + tail]);
    expect(extractSlopProfile([{ text: "within a few years", asked: "ageRange" }], p).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile(["I'll move within a few years"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "within a few years from now" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "within a few years older than me" + tail]).ageRange?.value).toBeUndefined();
  });

  it("never reads an excluded range as the range it excludes", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "nobody's in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one's in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not ever be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "none of them should be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody's 25 to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not ever be 25 to early 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be aged 25 to 30" + tail]).ageRange?.value).toBeUndefined();
  });

  it("flips subject-negated and ever-modal bounds to the side they keep", () => {
    expect(extractSlopProfile(["nobody's under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["nobody's over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["nobody under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["none of them are under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([base + "must not ever be over 40" + tail]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile([base + "must not ever be under 25" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["no one over 40"]).ageRange?.value).toEqual([18, 40]);
  });
});
