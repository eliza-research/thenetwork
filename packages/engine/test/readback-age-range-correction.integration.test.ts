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

describe("dating onboarding suppressed decade spans do not resurrect", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("does not read the second half of a self-stated decade pair as a wanted range", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, i'm in my early to late 30s, looking for someone older, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, i'm in my early to late thirties, looking for someone older, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men in their 40s. i'm in my early to late 30s, looking for someone older, within 10 miles, something casual."]).ageRange?.value).toEqual([40, 49]);
  });

  it("does not let a negated decade pair overwrite a wanted range with its second half", () => {
    expect(extractSlopProfile([base + "in their 40s, not early to late 30s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "not early to late 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their forties, not early to late thirties" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "in their 40s, not mid to late 30s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "in their 40s, not early and late 30s" + tail]).ageRange?.value).toEqual([40, 49]);
  });

  it("does not resurrect a negated, reversed, or self-stated number-decade span through its decade half", () => {
    expect(extractSlopProfile([base + "in their 40s, not 25 to late 30s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "not 25 to late 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 40s, 35 to early 30s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "35 to early 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 40s, late 30s to 25" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, i'm in my late 20s to 35, looking for someone older, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
  });

  it("leaves wanted decade pairs and number-decade spans as they were", () => {
    expect(extractSlopProfile([base + "in their early to late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "25 to early 30s" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractSlopProfile([base + "in their late 20s to 35" + tail]).ageRange?.value).toEqual([26, 35]);
    expect(extractSlopProfile([base + "in their late to early 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "early to late 30s", asked: "ageRange" }]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([{ text: "not early to late 30s", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "35 to early 30s", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
  });
});
