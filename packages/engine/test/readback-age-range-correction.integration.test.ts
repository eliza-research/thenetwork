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

describe("dating onboarding decade age-range attached tails", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("widens a wanted decade on an onwards or even-comparative tail", () => {
    expect(extractSlopProfile([base + "in their 30s onwards" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "in their 30s onward" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "in their thirties onwards" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "in their 30s or even older" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "in their 30s and even older" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "in their 30s or even younger" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "in their late 30s onwards" + tail]).ageRange?.value).toEqual([36, 99]);
    expect(extractSlopProfile([base + "not only men in their 30s onwards" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([{ text: "30s onwards", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([{ text: "30s or even younger", asked: "ageRange" }]).ageRange?.value).toEqual([18, 39]);
  });

  it("widens decade pairs, decade ranges, and number-to-decade ranges on the tail", () => {
    expect(extractSlopProfile([base + "in their early to late 30s onwards" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "in their early to late 30s or even younger" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "in their late 20s to mid 30s onwards" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "in their 30s to 40s onwards" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "25 to early 30s onwards" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([base + "25 to early 30s or even younger" + tail]).ageRange?.value).toEqual([18, 33]);
    expect(extractSlopProfile([base + "late 20s to 35 onwards" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "30-something onwards" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "thirty-something or even older" + tail]).ageRange?.value).toEqual([30, 99]);
  });

  it("flips an excluded decade tail to the side it keeps", () => {
    expect(extractSlopProfile([base + "must not ever be in their 30s onwards" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "must not ever be in their 30s or even older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "must not ever be in their 30s or even younger" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "nobody in their 30s onwards" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not in their 30s onwards" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "don't want anyone in their 30s onwards" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "don't want anyone in their 30s or even younger" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "no guys in their 30s onwards" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "never date anyone in their thirties or even older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "don't want anyone in their 20s onwards" + tail]).ageRange?.value).toEqual([18, 19]);
    expect(extractSlopProfile([{ text: "must not ever be in their 30s or even older", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
    expect(readBack(extractSlopProfile([base + "must not ever be in their 30s or even younger" + tail]))).toContain("40+");
  });

  it("flips excluded pair, number-to-decade, and something tails, and composes with stated bounds", () => {
    expect(extractSlopProfile([base + "don't want anyone in their early to late 30s onwards" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "don't want anyone 25 to early 30s onwards" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "must not ever be 25 to early 30s or even older" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "don't want anyone 30-something onwards" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "must not ever be 30-something or even younger" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "don't want anyone in their 30s onwards but at least 20" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "20 to 40, don't want anyone in their 30s onwards" + tail]).ageRange?.value).toEqual([20, 29]);
  });

  it("records no age constraint for a waived decade requirement", () => {
    expect(extractSlopProfile([base + "nobody has to be in their 30s onwards" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be in their 30s or even older" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be in their thirties onwards" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be in their early to late 30s onwards" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be 25 to early 30s onwards" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't have to date anyone in their 30s onwards" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "nobody has to be in their 30s onwards", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "25 to 35, nobody has to be in their 30s onwards" + tail]).ageRange?.value).toEqual([25, 35]);
  });

  it("keeps plain decades, relative tails, and self-decade statements unchanged", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their 30s or even older than me" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile(["I'm in my 30s onwards, looking for men 25 to 30"]).ageRange?.value).toEqual([25, 30]);
  });
});
