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

describe("dating onboarding pre-number age bounds with above, the age of, and min/max age", () => {
  it("reads above and the-age-of bounds as the limits they state", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men over the age of 25, within 10 miles, something casual."]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men above 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men above the age of 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for women under the age of 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for women below the age of 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for women up to the age of 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men over the age of 25 and under the age of 40"]).ageRange?.value).toEqual([26, 39]);
    expect(extractSlopProfile(["looking for men above 25 and below 40"]).ageRange?.value).toEqual([26, 39]);
    expect(extractSlopProfile([{ text: "above 25", asked: "ageRange" }]).ageRange?.value).toEqual([26, 99]);
  });

  it("reads minimum/maximum age, no-less-than, and upwards-of bounds", () => {
    expect(extractSlopProfile(["looking for men minimum age 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men minimum age of 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men min age 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women max age 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women maximum age 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women maximum age of 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men no less than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men upwards of 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([{ text: "maximum age 40", asked: "ageRange" }]).ageRange?.value).toEqual([18, 40]);
  });

  it("reads negated below/above bounds as the limits they state", () => {
    expect(extractSlopProfile(["looking for men nobody below 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men not below 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women nobody above 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women not above 40"]).ageRange?.value).toEqual([18, 40]);
  });

  it("keeps the unit, under-18, inversion, and plain-bound guards", () => {
    expect(extractSlopProfile(["looking for men over 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for women below 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men above 25 miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men over the age of 25 minutes away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for women maximum age 40 miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for women under the age of 17"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men above 40 and below 25"]).ageRange?.value).toBeUndefined();
  });
});
