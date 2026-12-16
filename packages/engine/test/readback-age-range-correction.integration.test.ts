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

describe("dating onboarding before-turning age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"before turning 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "before turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before turning 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before turning 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "before they turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before she turns 35" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "well before turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "before turning 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"before their 30th birthday\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "before their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before her 40th birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before his 25th birthday" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "before 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before their 21st birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([{ text: "before their 30th birthday", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a stated floor alongside the turning cap", () => {
    expect(extractSlopProfile([base + "before turning 40, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "over 25, before turning 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "before turning 30, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "at least 30, before their 40th birthday" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("keeps the stricter cap when a turning cap meets a stated cap", () => {
    expect(extractSlopProfile([base + "under 25, before turning 30" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "before turning 30, under 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "under 35, before turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "25 max, before turning 30" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "before turning 40, before turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before turning 30, before turning 40" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "under 25, before their 30th birthday" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("keeps self, excluded, and unit turning phrases reading as before", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before my 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before i turn 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be before turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody before turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone before turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to be before turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before turning 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before turning 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "before turning 30", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });
});
