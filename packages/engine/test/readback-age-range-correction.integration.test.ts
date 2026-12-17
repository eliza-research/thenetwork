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

describe("dating onboarding life-ordinal age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"in their 30th year\" as age 29, not as no age range", () => {
    expect(extractSlopProfile([base + "in their 30th year" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "in her 30th year" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "in his 40th year" + tail]).ageRange?.value).toEqual([39, 39]);
    expect(extractSlopProfile([base + "in their thirtieth year" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "in their twenty-first year" + tail]).ageRange?.value).toEqual([20, 20]);
    expect(extractSlopProfile([base + "entering their 30th year" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "in the 30th year of their life" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "in their 19th year" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([{ text: "in their 30th year", asked: "ageRange" }]).ageRange?.value).toEqual([29, 29]);
  });

  it("reads \"in their third decade\" as the 20s and \"in their fourth decade\" as the 30s", () => {
    expect(extractSlopProfile([base + "in their third decade" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "in their fourth decade" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in the third decade of their life" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "in their 3rd decade" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "in their second decade" + tail]).ageRange?.value).toEqual([18, 19]);
    expect(extractSlopProfile([base + "early in their third decade" + tail]).ageRange?.value).toEqual([20, 23]);
    expect(extractSlopProfile([base + "late in their third decade" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "in the late part of their third decade" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "in their third decade", asked: "ageRange" }]).ageRange?.value).toEqual([20, 29]);
  });

  it("merges a bound stated beside a life-ordinal range, keeping the stricter side", () => {
    expect(extractSlopProfile([base + "under 40, in their 30th year" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "over 25, in their third decade" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "under 25, in their third decade" + tail]).ageRange?.value).toEqual([20, 24]);
  });

  it("reads no range when a stated bound contradicts the life-ordinal range", () => {
    expect(extractSlopProfile([base + "under 25, in their 30th year" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 40, in their third decade" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 30, in their 30th year" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 30th year, under 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 40 and under 25, in their third decade" + tail]).ageRange?.value).toBeUndefined();
  });

  it("leaves years and decades counted from something else, negated and not-yet phrases, and below-adult ordinals unread", () => {
    expect(extractSlopProfile([base + "in their 30th year of marriage" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their third decade of marriage" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 30th year at the company" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not in their 30th year" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "yet to enter their 30th year" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 18th year" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their first decade" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});
