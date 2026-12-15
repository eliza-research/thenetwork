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

describe("dating onboarding something-decade age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads a something decade as the decade it names", () => {
    expect(extractSlopProfile([base + "thirty-something" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "30-something" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "forty-something" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "twenty-something" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "someone who is thirty-something" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("reads a something-decade pre-bound as the ages above or below the decade", () => {
    expect(extractSlopProfile([base + "past their thirty-something" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "well past their thirty-something" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "beyond their forty-something" + tail]).ageRange?.value).toEqual([50, 99]);
    expect(extractSlopProfile([base + "out of their thirty-something" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "before their thirty-something" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before their forty-something" + tail]).ageRange?.value).toEqual([18, 39]);
  });

  it("does not let an earlier something decade overwrite a later mention", () => {
    expect(extractSlopProfile([base + "thirty-something, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "thirty-something, in their 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "thirty-something, early to late 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "past their thirty-something, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "25 to 35, past their thirty-something" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "in their 40s, thirty-something" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("ignores self-stated and negated something decades", () => {
    expect(extractSlopProfile(["I'm thirty-something, looking for men in their 40s, within 10 miles, something casual."]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile(["I'm thirty-something and looking for someone older, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not thirty-something" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not past their thirty-something" + tail]).ageRange?.value).toBeUndefined();
  });
});
