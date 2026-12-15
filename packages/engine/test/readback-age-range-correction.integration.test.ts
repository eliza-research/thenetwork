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

describe("dating onboarding exceed/pass age bounds", () => {
  it("reads negated exceed, pass, past and beyond forms as caps", () => {
    expect(extractSlopProfile(["looking for men must not exceed 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men can't exceed 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men age not to exceed 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men no one exceeding 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men must not pass 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men not past 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men must not go beyond 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men capped at 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men age limit 40"]).ageRange?.value).toEqual([18, 40]);
  });

  it("reads plain exceed, past, beyond and comparative forms as floors", () => {
    expect(extractSlopProfile(["looking for men must exceed 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men past 40"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men past the age of 40"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men beyond 40"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men in excess of 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men greater than 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men must reach 25"]).ageRange?.value).toEqual([25, 99]);
  });

  it("keeps strictness on reach, fall-short and negated comparatives", () => {
    expect(extractSlopProfile(["looking for men must not reach 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men fall short of 25"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men must not fall short of 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men not lower than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men not greater than 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men lower than 40"]).ageRange?.value).toEqual([18, 39]);
  });

  it("includes the endpoint on at-or and equal-to forms and flips bare not inclusive bounds", () => {
    expect(extractSlopProfile(["looking for men at or above 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men at or below 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men at or over 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men greater than or equal to 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men less than or equal to 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men up to and including 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men 40 inclusive"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men not at least 25"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men not at most 40"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men 25 onward"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men starting at 25"]).ageRange?.value).toEqual([25, 99]);
  });

  it("combines exceed bounds with existing bounds and keeps the unit and permission guards", () => {
    expect(extractSlopProfile(["looking for men at least 25 but must not exceed 40"]).ageRange?.value).toEqual([25, 40]);
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men at least 25 but must not exceed 40, within 10 miles, something casual."]).ageRange?.value).toEqual([25, 40]);
    expect(extractSlopProfile(["looking for men over 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men under 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must not exceed 40 miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men doesn't have to exceed 40"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men need not exceed 40"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must exceed 40 and must not exceed 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not exceed 17"]).ageRange?.value).toBeUndefined();
    // On this branch alone a modal be-form strict bound reads no range rather than its
    // opposite; the flip itself is #11691's.
    expect(extractSlopProfile(["looking for men must not be over 40"]).ageRange?.value).toBeUndefined();
  });

  it("reads no relative bound from a negated relative-age phrase", () => {
    const base = "I'm a woman, 30, zip 11211, looking for men ";
    const tail = ", within 10 miles, something casual.";
    expect(extractSlopProfile([base + "within 5 years of my age" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "not within 5 years of my age" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be around my age" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not more than 5 years older or younger" + tail]).ageRange?.value).toEqual([25, 35]);
  });
});
