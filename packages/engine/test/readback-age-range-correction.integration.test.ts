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

describe("dating onboarding trailing-yet age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"hasn't hit their 30s yet\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "hasn't hit their 30s yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "haven't reached their 40s yet" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "hasn't entered his 20s yet" + tail]).ageRange?.value).toEqual([18, 19]);
    expect(extractSlopProfile([base + "hasn't hit their thirties yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has not hit their 50s yet" + tail]).ageRange?.value).toEqual([18, 49]);
    expect(extractSlopProfile([{ text: "hasn't hit their 30s yet", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads qualified, paired, and in-yet decades below their first age", () => {
    expect(extractSlopProfile([base + "hasn't hit their late 20s yet" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "hasn't reached their mid 30s yet" + tail]).ageRange?.value).toEqual([18, 32]);
    expect(extractSlopProfile([base + "hasn't hit their early to mid 30s yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "isn't in their 30s yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not in their 40s yet" + tail]).ageRange?.value).toEqual([18, 39]);
  });

  it("reads \"hasn't turned 30 yet\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "hasn't turned 30 yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "haven't hit 40 yet" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "hasn't reached 25 yet" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "hasn't turned 30 years old yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't turned 40 yet, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("keeps plain decades, self decades, and unit phrases reading as before", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "has hit their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their 30s yet" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "not in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "turned 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "haven't hit my 30s yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't hit 30 miles yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't hit the gym yet" + tail]).ageRange?.value).toBeUndefined();
  });
});
