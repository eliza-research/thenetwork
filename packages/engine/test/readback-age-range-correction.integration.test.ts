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

describe("dating onboarding decade bound tails and prefixes", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("widens a decade upward on more, ampersand, minimum, and at-least bounds", () => {
    expect(extractSlopProfile([base + "30s or more" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "30s and more" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "30s & up" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "30s & older" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "30s & over" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "30s & above" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "at least 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "at least in their 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "minimum 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "30s minimum" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "late 30s or more" + tail]).ageRange?.value).toEqual([36, 99]);
    expect(extractSlopProfile([base + "early to late 30s or more" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile(["looking for someone thirties or more"]).ageRange?.value).toEqual([30, 99]);
  });

  it("widens a decade downward on less, ampersand, maximum, and at-most bounds", () => {
    expect(extractSlopProfile([base + "30s or less" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "30s and less" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "30s & younger" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "30s & under" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "30s & below" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "at most 40s" + tail]).ageRange?.value).toEqual([18, 49]);
    expect(extractSlopProfile([base + "at most in their 40s" + tail]).ageRange?.value).toEqual([18, 49]);
    expect(extractSlopProfile([base + "40s maximum" + tail]).ageRange?.value).toEqual([18, 49]);
  });

  it("keeps plain, self, negated, and unit-bound decades unchanged", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "late 30s" + tail]).ageRange?.value).toEqual([36, 39]);
    expect(extractSlopProfile(["i am in my 30s & up"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not 30s or more" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "30s or more miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "30s to 40s" + tail]).ageRange?.value).toEqual([30, 49]);
  });
});
