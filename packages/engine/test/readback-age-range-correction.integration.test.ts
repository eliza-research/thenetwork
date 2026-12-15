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

describe("dating onboarding negated bound-phrase age flips", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("flips subject- and modal-negated pre-number bounds to the side they keep", () => {
    expect(extractSlopProfile([base + "nobody's max 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "nobody's minimum 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "nobody is up to 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "nobody's no younger than 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "must not ever be at most 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "must not ever be no older than 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "never ever be over 40" + tail]).ageRange?.value).toEqual([18, 40]);
  });

  it("flips subject- and modal-negated post-number bounds to the side they keep", () => {
    expect(extractSlopProfile([base + "nobody's 25 and up" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "nobody's 40 or less" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "nobody's 25 upwards" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "nobody's 40 and under" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "must not ever be 25 or older" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "must not ever be 25+" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("flips allowed, aged, and should-ever negated bounds, tightening against other bounds", () => {
    expect(extractSlopProfile([base + "nobody's allowed to be under 25" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([base + "nobody's aged 25 or younger" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "nobody's 25 years old or younger" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "nobody should ever be 25 or younger" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "no one's allowed to be over 40" + tail]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile([base + "nobody's older than 40 but at least 25" + tail]).ageRange?.value).toEqual([25, 40]);
    expect(extractSlopProfile([base + "nobody's at least 25 but nobody's over 40" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("keeps positive bounds and unit mentions reading as before", () => {
    expect(extractSlopProfile([base + "at least 25" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([base + "up to 40" + tail]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile([base + "must be over 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "nobody's max 40 miles" + tail]).ageRange?.value).toBeUndefined();
  });
});
