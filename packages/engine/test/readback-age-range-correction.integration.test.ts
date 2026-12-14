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

describe("dating onboarding modal-negated age bounds", () => {
  it("reads a modal-negated floor as the floor it states, not its opposite", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men who must not be below 25, within 10 miles, something casual."]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men must not be under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men should not be younger than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men can't be younger than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men cannot be below 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men shouldn't be under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men must not be less than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men not be under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men no one should be under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men nobody can be below 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men no one is under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men who aren't younger than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([{ text: "must not be below 25", asked: "ageRange" }]).ageRange?.value).toEqual([25, 99]);
  });

  it("reads a modal-negated cap as the cap it states, not its opposite", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men who can't be over 40, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men must not be over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women should not be older than 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women cannot be above 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women must not be more than 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women won't be over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men cant be over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women no one should be over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women nobody must be older than 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for women who aren't over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile([{ text: "can't be over 40", asked: "ageRange" }]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men must not be below 25 and can't be over 40"]).ageRange?.value).toEqual([25, 40]);
  });

  it("keeps positive modals, the unit guard, and the under-18 and inversion guards", () => {
    expect(extractSlopProfile(["looking for men must be over 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for women must be under 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must be no younger than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men must not be below 25 miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men can't be over 40 minutes away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be over 17"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be below 40 and can't be over 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men nobody below 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must be 25 years old"]).ageRange?.value).toBeUndefined();
  });
});
