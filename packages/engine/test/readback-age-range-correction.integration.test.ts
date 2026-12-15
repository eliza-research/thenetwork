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

describe("dating onboarding decade age-range pre-bounds", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads a wanted decade pre-bound as the ages above or below its decade", () => {
    expect(extractSlopProfile([base + "past their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "beyond their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "well past their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "past their thirties" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "past their 40s" + tail]).ageRange?.value).toEqual([50, 99]);
    expect(extractSlopProfile([base + "past 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "out of their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "not only men past their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "before their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before their 20s" + tail]).ageRange?.value).toEqual([18, 19]);
    expect(extractSlopProfile([{ text: "past their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([{ text: "past 30s", asked: "ageRange" }]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([{ text: "before their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads pre-bound decade parts, pairs, and ranges from the span they name", () => {
    expect(extractSlopProfile([base + "past their late 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "past their early 30s" + tail]).ageRange?.value).toEqual([34, 99]);
    expect(extractSlopProfile([base + "past their mid 30s" + tail]).ageRange?.value).toEqual([37, 99]);
    expect(extractSlopProfile([base + "past their early to late 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "past their 30s to 40s" + tail]).ageRange?.value).toEqual([50, 99]);
    expect(extractSlopProfile([base + "before their late 30s" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "before their early 20s" + tail]).ageRange?.value).toEqual([18, 19]);
  });

  it("flips an excluded decade pre-bound to the side it keeps", () => {
    expect(extractSlopProfile([base + "don't want anyone past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "don't want anyone beyond their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "don't want anyone past their early 30s" + tail]).ageRange?.value).toEqual([18, 33]);
    expect(extractSlopProfile([base + "don't want anyone out of their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "no men past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "no guys beyond their 40s" + tail]).ageRange?.value).toEqual([18, 49]);
    expect(extractSlopProfile([base + "never date anyone past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "except anyone past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "nobody past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "no one beyond their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "must not be past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "must not ever be past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "can't be past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "never past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "someone not past their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "don't want anyone before their 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "nobody before their 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "must not be before their 40s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "don't want anyone past their early to late 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([{ text: "don't want anyone past their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 39]);
  });

  it("composes an excluded pre-bound with stated bounds and ranges, and waives it when the requirement is waived", () => {
    expect(extractSlopProfile([base + "don't want anyone past their 30s but at least 25" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "20 to 50, no men past their 30s" + tail]).ageRange?.value).toEqual([20, 39]);
    expect(extractSlopProfile([base + "40 to 50, no men past their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be past their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't have to date anyone past their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be before their 30s" + tail]).ageRange?.value).toBeUndefined();
  });

  it("leaves plain decades and self-decade statements as they were", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their late 20s to mid 30s" + tail]).ageRange?.value).toEqual([26, 36]);
    expect(extractSlopProfile([base + "into their 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, i'm past my 30s, looking for men in their 30s, within 10 miles, something casual."]).ageRange?.value).toEqual([30, 39]);
  });
});
