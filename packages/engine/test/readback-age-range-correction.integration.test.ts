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

describe("dating onboarding post-number modal-negated age bounds", () => {
  it("reads a negated post-number cap as the floor it states, not its opposite", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men who must not be 25 or younger, within 10 miles, something casual."]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men must not be 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men can't be 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for women should not be 40 or younger"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men cannot be 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men must not be 40 max"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for women can't be 40 at most"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men no one should be 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men who aren't 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men must not be 25 or less"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men must not be 25 years of age or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([{ text: "must not be 25 or younger", asked: "ageRange" }]).ageRange?.value).toEqual([26, 99]);
  });

  it("reads a negated post-number floor as the cap it states, not its opposite", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men who can't be 40 or older, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men can't be 40 or older"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must not be 40 or older"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must not be 25+"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for women should not be 40 and up"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men won't be 40 or older"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must not be 25 or more"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men must not be 25 years of age or older"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([{ text: "can't be 40 or older", asked: "ageRange" }]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must not be 25 or younger and can't be 40 or older"]).ageRange?.value).toEqual([26, 39]);
  });

  it("keeps positive post-number bounds, the unit guard, and the under-18 and inversion guards", () => {
    expect(extractSlopProfile(["looking for men must be 25 or older"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women must be 40 or younger"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men must not be 25 or younger miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men can't be 40 or older minutes away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be 18 or older"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be 99 or younger"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be 40 or younger and can't be 25 or older"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be 25 years old"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must be 25 years old"]).ageRange?.value).toBeUndefined();
  });
});
