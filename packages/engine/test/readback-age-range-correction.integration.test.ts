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

describe("dating onboarding decade offset age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads years into a decade as the exact age past its start", () => {
    expect(extractSlopProfile([base + "two years into their 30s" + tail]).ageRange?.value).toEqual([32, 32]);
    expect(extractSlopProfile([base + "a year into her 20s" + tail]).ageRange?.value).toEqual([21, 21]);
    expect(extractSlopProfile([base + "3 years into his 40s" + tail]).ageRange?.value).toEqual([43, 43]);
    expect(extractSlopProfile([base + "nine years into their 50s" + tail]).ageRange?.value).toEqual([59, 59]);
    expect(extractSlopProfile([base + "two years into their thirties" + tail]).ageRange?.value).toEqual([32, 32]);
  });

  it("reads the ordinal year of a decade as the exact age it names", () => {
    expect(extractSlopProfile([base + "in the third year of her 40s" + tail]).ageRange?.value).toEqual([42, 42]);
    expect(extractSlopProfile([base + "second year of their 30s" + tail]).ageRange?.value).toEqual([31, 31]);
    expect(extractSlopProfile([base + "in the 5th year of their 20s" + tail]).ageRange?.value).toEqual([24, 24]);
    expect(extractSlopProfile([base + "year four of his 50s" + tail]).ageRange?.value).toEqual([53, 53]);
    expect(extractSlopProfile([base + "ninth year of their 60s" + tail]).ageRange?.value).toEqual([68, 68]);
  });

  it("refines only its own leg of a span and keeps stated bounds beside it", () => {
    expect(extractSlopProfile([base + "late 20s to two years into their 30s" + tail]).ageRange?.value).toEqual([26, 32]);
    expect(extractSlopProfile([base + "25 to two years into their 30s" + tail]).ageRange?.value).toEqual([25, 32]);
    expect(extractSlopProfile([base + "two years into their 20s to 35" + tail]).ageRange?.value).toEqual([22, 35]);
    expect(extractSlopProfile([base + "two years into their 20s to late 30s" + tail]).ageRange?.value).toEqual([22, 39]);
    expect(extractSlopProfile([base + "two years into their 20s to three years into their 30s" + tail]).ageRange?.value).toEqual([22, 33]);
    expect(extractSlopProfile([base + "under 40, two years into their 30s" + tail]).ageRange?.value).toEqual([32, 32]);
    expect(extractSlopProfile([{ text: "two years into their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([32, 32]);
    expect(extractSlopProfile([{ text: "third year of their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([32, 32]);
  });

  it("keeps the plain decade read when the offset phrase is excluded", () => {
    expect(extractSlopProfile([base + "my brother is two years into his 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "she will be in the third year of her 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "not two years into their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "nobody has to be two years into their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "two years into their 30s degrees" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("leaves self offset statements unread", () => {
    expect(extractSlopProfile([base + "i'm two years into my 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in the third year of my 40s" + tail]).ageRange?.value).toBeUndefined();
  });
});
