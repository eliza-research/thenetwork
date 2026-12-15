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

describe("dating onboarding explicit any-age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads an explicit any-age preference as the full adult range", () => {
    expect(extractSlopProfile([base + "any age" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "age doesn't matter" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "open to any age" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "no age preference" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "age is just a number" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "no max age" + tail]).ageRange?.value).toEqual([18, 99]);
  });

  it("reads a bare any-age answer to the age-range question", () => {
    expect(extractSlopProfile([{ text: "any", asked: "ageRange" }]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([{ text: "doesn't matter", asked: "ageRange" }]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([{ text: "no preference", asked: "ageRange" }]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([{ text: "all ages", asked: "ageRange" }]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([{ text: "any age", asked: "ageRange" }]).ageRange?.value).toEqual([18, 99]);
  });

  it("keeps a stated constraint beside an any-age phrase", () => {
    expect(extractSlopProfile([base + "any age over 25" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "any age under 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "age is just a number, 25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile([base + "25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile([base + "within 5 years of my age" + tail]).ageRange?.value).toEqual([25, 35]);
  });

  it("does not read a refused or non-age any as an age range", () => {
    expect(extractSlopProfile([{ text: "not any age", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "any age is not fine", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "any age isn't fine", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "any ages aren't fine", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm not looking for any age" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "any age isn't fine" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "gender doesn't matter" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "anywhere in the city" + tail]).ageRange?.value).toBeUndefined();
  });

  it("lets an any-age correction replace a stored range and complete the profile", () => {
    const p = extractSlopProfile([base + "25-35" + tail]);
    expect(p.ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "actually any age", asked: "ageRange" }], p).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "25 to 30. actually any age" + tail]).ageRange?.value).toEqual([18, 99]);

    const anyProfile = extractSlopProfile([base + "any age" + tail]);
    expect(readBack(anyProfile)).toContain("18+");
    const answered = applyCorrection(anyProfile, "yes");
    expect(answered.ageRange?.value).toEqual([18, 99]);
    expect(answered.confirmed).toBe(true);
    expect(answered.matchable).toBe(true);
  });
});
