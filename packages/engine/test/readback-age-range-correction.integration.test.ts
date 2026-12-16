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

describe("dating onboarding not-yet decade age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"not yet in their 30s\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "not yet in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet in her 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "not yet in his 20s" + tail]).ageRange?.value).toEqual([18, 19]);
    expect(extractSlopProfile([base + "not yet in their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet in their 50s" + tail]).ageRange?.value).toEqual([18, 49]);
    expect(extractSlopProfile([{ text: "not yet in their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads qualified and paired not-yet decades below their first age", () => {
    expect(extractSlopProfile([base + "not yet in their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "not yet in their mid 30s" + tail]).ageRange?.value).toEqual([18, 32]);
    expect(extractSlopProfile([base + "not yet in their early 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "not yet in their late 30s" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "not yet in their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet in their 30s or 40s" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps plain decades, self decades, and non-decade not-yet phrases reading as before", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "still in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "yet in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their 30s or 40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "not yet in my 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not yet 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not yet interested in dating" + tail]).ageRange?.value).toBeUndefined();
  });
});
