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

describe("dating onboarding spelled approximate ages", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads spelled approximate ages as the +-3 range they state, like their digit twins", () => {
    expect(extractSlopProfile([base + "around thirty" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "about twenty-five" + tail]).ageRange?.value).toEqual([22, 28]);
    expect(extractSlopProfile([base + "roughly forty" + tail]).ageRange?.value).toEqual([37, 43]);
    expect(extractSlopProfile([base + "close to thirty-five" + tail]).ageRange?.value).toEqual([32, 38]);
    expect(extractSlopProfile([base + "approximately thirty" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "thirty or so" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "thirtyish" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for someone who is around thirty" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([{ text: "around thirty", asked: "ageRange" }]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "around eighteen" + tail]).ageRange?.value).toEqual([18, 21]);
  });

  it("keeps digit approximations, self statements, units, and sub-18 readings unchanged", () => {
    expect(extractSlopProfile([base + "around 30" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "30 or so" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile(["I'm around thirty, zip 11211, looking for men" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "around thirty miles away" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "around thirty years old" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "around fifteen" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "around thirty-somethings" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "25-35" + tail]).ageRange?.value).toEqual([25, 35]);
  });
});
