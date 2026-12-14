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

describe("dating onboarding post-number age bounds and more/less-than limits", () => {
  it("reads years-of-age post-number bounds as the limits they state", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men 25 years of age or older, within 10 miles, something casual."]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men 25 years of age or over"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men 25 years of age and above"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women 40 years of age or younger"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women 40 years of age and under"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men 25 years of age or older and 40 years of age or younger"]).ageRange?.value).toEqual([25, 40]);
    expect(extractSlopProfile([{ text: "25 years of age or older", asked: "ageRange" }]).ageRange?.value).toEqual([25, 99]);
  });

  it("reads post-number minimum, maximum, upwards, and or-more/or-less bounds", () => {
    expect(extractSlopProfile(["looking for men 25 minimum"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men 25 years minimum"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women 40 maximum"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women 40 years maximum"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men from 25 upwards"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men 25 or more"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women 40 or less"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men 25 minimum and 40 maximum"]).ageRange?.value).toEqual([25, 40]);
  });

  it("reads more-than and less-than bounds as the strict limits they state", () => {
    expect(extractSlopProfile(["looking for men more than 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for women less than 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men more than 25 years old"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men more than 25 and less than 40"]).ageRange?.value).toEqual([26, 39]);
    expect(extractSlopProfile([{ text: "more than 25", asked: "ageRange" }]).ageRange?.value).toEqual([26, 99]);
  });

  it("keeps the unit, under-18, inversion, and negated-comparator guards", () => {
    expect(extractSlopProfile(["looking for men over 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men 25 years of age or older miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men 25 minimum miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for women 40 maximum miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men more than 25 miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for women less than 40 minutes away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for women 17 years of age or younger"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men 40 years of age or older and 25 years of age or younger"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men no less than 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men 25 years old"]).ageRange?.value).toBeUndefined();
  });
});
