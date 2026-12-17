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

describe("dating onboarding decade subrange age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads upper/high and lower/low decade parts as the late and early parts they name", () => {
    expect(extractSlopProfile([base + "in their upper 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "in their lower 30s" + tail]).ageRange?.value).toEqual([30, 33]);
    expect(extractSlopProfile([base + "in their high 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "in their low 30s" + tail]).ageRange?.value).toEqual([30, 33]);
    expect(extractSlopProfile([base + "in their upper thirties" + tail]).ageRange?.value).toEqual([36, 39]);
    expect(extractSlopProfile([base + "in her lower twenties" + tail]).ageRange?.value).toEqual([20, 23]);
    expect(extractSlopProfile([base + "upper 20s to lower 30s" + tail]).ageRange?.value).toEqual([26, 33]);
    expect(extractSlopProfile([base + "25 to upper 20s" + tail]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([base + "upper 20s to 35" + tail]).ageRange?.value).toEqual([26, 35]);
  });

  it("reads middle, half, and end frames as the subranges they state", () => {
    expect(extractSlopProfile([base + "in the middle of their 30s" + tail]).ageRange?.value).toEqual([33, 36]);
    expect(extractSlopProfile([base + "in the middle of her 20s" + tail]).ageRange?.value).toEqual([23, 26]);
    expect(extractSlopProfile([base + "in the upper half of their 20s" + tail]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([base + "in the lower half of their 30s" + tail]).ageRange?.value).toEqual([30, 34]);
    expect(extractSlopProfile([base + "in the first half of their 40s" + tail]).ageRange?.value).toEqual([40, 44]);
    expect(extractSlopProfile([base + "in the second half of their 20s" + tail]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([base + "at the upper end of their 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "at the lower end of their 30s" + tail]).ageRange?.value).toEqual([30, 33]);
  });

  it("refines only its own leg of a span and keeps stated bounds beside it", () => {
    expect(extractSlopProfile([base + "late 20s to the middle of their 30s" + tail]).ageRange?.value).toEqual([26, 36]);
    expect(extractSlopProfile([base + "upper half of their 20s to the lower half of their 30s" + tail]).ageRange?.value).toEqual([25, 34]);
    expect(extractSlopProfile([base + "under 40, in their upper 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "over 25, in the upper half of their 20s" + tail]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([{ text: "upper 20s", asked: "ageRange" }]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "middle of their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([33, 36]);
  });

  it("keeps the plain decade read when the subrange phrase is excluded", () => {
    expect(extractSlopProfile([base + "my brother is in the middle of his 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "she will be in the middle of her 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "not in the middle of their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "nobody has to be in the middle of their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in the middle of their 30s degrees" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "halfway through their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("leaves self subrange statements unread", () => {
    expect(extractSlopProfile([base + "in my upper 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm in the middle of my 30s" + tail]).ageRange?.value).toBeUndefined();
  });
});
