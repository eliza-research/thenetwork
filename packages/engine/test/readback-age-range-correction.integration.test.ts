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

describe("dating onboarding not-yet verb age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"not yet 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "not yet 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "not yet turned 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet hit 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "not 30 yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "isn't 30 yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has yet to turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't yet turned 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet 30 years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "not yet 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"not yet entered their 30s\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "not yet entered their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet hit their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "yet to enter their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't yet entered their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "isn't yet in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet entered their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet entered their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "not yet entered their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "not yet entered their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a stated floor and the stricter cap alongside the not-yet cap", () => {
    expect(extractSlopProfile([base + "not yet 40, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "over 25, not yet 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "under 25, not yet 30" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "not yet 30, under 25" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("keeps self, excluded, and unit not-yet phrases reading as before", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet entered my 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm not yet 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be not yet 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody not yet 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone not yet 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to be not yet 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be not yet entered their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone not yet entered their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not yet 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not yet 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not yet 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not yet 30 years" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "not yet 30", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });
});
