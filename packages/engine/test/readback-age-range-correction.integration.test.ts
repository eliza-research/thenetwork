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

describe("dating onboarding last age mention wins across range loops", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("does not let an earlier decade overwrite a later decade pair", () => {
    expect(extractSlopProfile([base + "in their 40s, early to late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their forties, early to late thirties" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their 40s, mid to late 30s" + tail]).ageRange?.value).toEqual([33, 39]);
    expect(extractSlopProfile([base + "in their 40s, early and late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("does not let an earlier decade or pair overwrite a later numeric range", () => {
    expect(extractSlopProfile([base + "in their 40s, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "in their 50s, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "early to late 30s, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "early to late 40s, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "past their 30s, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
  });

  it("does not let an earlier number-decade span overwrite a later decade or pair", () => {
    expect(extractSlopProfile([base + "25 to early 30s, in their 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "25 to early 30s, early to late 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "late 20s to 35, in their 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "25 to 35, in their 40s, early to late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("leaves mentions that already read in text order as they were", () => {
    expect(extractSlopProfile([base + "early to late 30s, in their 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "25 to 35, early to late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their 40s, 25 to early 30s" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractSlopProfile([base + "in their early to late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "25 to early 30s" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractSlopProfile([base + "in their late 20s to 35" + tail]).ageRange?.value).toEqual([26, 35]);
    expect(extractSlopProfile([base + "in their 30s to 40s" + tail]).ageRange?.value).toEqual([30, 49]);
  });
});
