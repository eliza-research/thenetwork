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

describe("dating onboarding before-reaching age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"before reaching 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "before reaching 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before hitting 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before reaching 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "before they reach 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before she reaches 35" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "before they hit 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching the age of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "well before reaching 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching 30 years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "before reaching 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"before hitting their 30s\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "before hitting their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching her 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before entering their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before hitting his 20s" + tail]).ageRange?.value).toEqual([18, 19]);
    expect(extractSlopProfile([base + "before hitting their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "before reaching their mid 30s" + tail]).ageRange?.value).toEqual([18, 32]);
    expect(extractSlopProfile([base + "before hitting their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching their 30s or 40s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "before hitting their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a stated floor alongside the reaching cap", () => {
    expect(extractSlopProfile([base + "before hitting 40, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "over 25, before reaching 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "before reaching 30, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
  });

  it("keeps self, excluded, and unit reaching phrases reading as before", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before hitting my 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before i reach 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody before hitting 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to be before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be before hitting their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone before hitting their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 30 years" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "before reaching 30", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });
});
