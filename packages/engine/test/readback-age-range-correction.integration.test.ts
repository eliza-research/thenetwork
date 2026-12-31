import { describe, expect, it } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";
import { applyCorrection, readBack } from "../src/packs/love/onboard.ts";

describe("dating onboarding read-back decade age-range correction", () => {
  const profile = () => extractLoveProfile([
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
    expect(extractLoveProfile([{ text: "yes, late twenties to mid thirties", asked: "seeks" }], p).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([{ text: "yes, thirties", asked: "distance" }], p).ageRange?.value).toEqual([25, 35]);
  });
});

describe("love onboarding decade ranges that count down", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("does not pin one age for a decade range whose named parts count down", () => {
    expect(extractLoveProfile([base + "late 30s to mid 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "mid 30s to early 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "late thirties to mid thirties" + tail]).ageRange?.value).toBeUndefined();
  });

  it("does not let a counting-down decade range replace a wanted range", () => {
    expect(extractLoveProfile([base + "in their 40s, late 30s to mid 30s" + tail]).ageRange?.value).toEqual([40, 49]);
  });

  it("leaves decade ranges that count up or narrow as they were", () => {
    expect(extractLoveProfile([base + "early 30s to mid 30s" + tail]).ageRange?.value).toEqual([30, 36]);
    expect(extractLoveProfile([base + "late 20s to mid 30s" + tail]).ageRange?.value).toEqual([26, 36]);
    expect(extractLoveProfile([base + "30s to early 30s" + tail]).ageRange?.value).toEqual([30, 33]);
    expect(extractLoveProfile([base + "mid 30s to 30s" + tail]).ageRange?.value).toEqual([33, 39]);
  });
});
