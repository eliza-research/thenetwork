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

describe("dating onboarding age bounds negated through verbs, ought, none, aged, and permission forms", () => {
  it("reads verb-carried, ought, none, and aged pre-number negations as the limits they state", () => {
    expect(extractSlopProfile(["looking for men must not go below 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men can't go over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men must not fall below 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men must not go less than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men no going below 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men ought not to be under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men ought not to be over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men none under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men none over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men none of them under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men must not be aged under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men must not be aged over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men must not go below 25 and can't go over 40"]).ageRange?.value).toEqual([25, 40]);
    expect(extractSlopProfile([{ text: "none under 25", asked: "ageRange" }]).ageRange?.value).toEqual([25, 99]);
  });

  it("reads ought, none, and aged post-number negations as the limits they state", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men who must not be aged 25 or younger, within 10 miles, something casual."]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men must not be aged 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men can't be aged 40 or older"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must not be aged 25+"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men must not be aged 40 max"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men ought not to be 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men ought not to be 40 or older"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men none 25 or younger"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men none 40 or older"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men must not be aged 25 or younger and can't be aged 40 or older"]).ageRange?.value).toEqual([26, 39]);
  });

  it("reads permission negations as stating no bound", () => {
    expect(extractSlopProfile(["looking for men doesn't have to be 25 or older"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men doesn't have to be under 40"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men don't have to be over 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men does not need to be at least 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men not required to be 25 or older"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men need not be 25 or older"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men need not be under 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men no need to be 25 or older"]).ageRange?.value).toBeUndefined();
  });

  it("reads negated inclusive bounds as the limits they state", () => {
    expect(extractSlopProfile(["looking for men must not be at least 25"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men can't be at least 25"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men must not be at most 40"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men must not be no younger than 25"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men must not be no older than 40"]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile(["looking for men none at least 25"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men must not be at least 40 and must not be at most 25"]).ageRange?.value).toEqual([26, 39]);
  });

  it("keeps positive bounds, reads negated pair ranges and decades as no range, and keeps the guards", () => {
    expect(extractSlopProfile(["looking for men can go up to 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men ought to be over 25"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men aged 25 or older"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men aged under 25"]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile(["looking for men aged 25 to 35"]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile(["looking for men has to be 25 or older"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men in their 30s"]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile(["looking for men must not be aged 25 to 35"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men none 25 to 35"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men not in their 30s"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be in their 30s"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be aged 25 or younger miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be aged 99 or younger"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men must not be aged 25 years old"]).ageRange?.value).toBeUndefined();
  });
});
