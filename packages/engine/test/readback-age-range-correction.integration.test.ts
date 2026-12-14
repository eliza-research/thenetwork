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

describe("dating onboarding negated single age bounds", () => {
  it("reads a negated floor as the floor it states", () => {
    expect(extractSlopProfile(["I'm a woman, 30, zip 11211, looking for men nobody under 25, within 10 miles, something casual."]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men no one under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men no younger than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men not under 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men not younger than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women nobody younger than 30"]).ageRange?.value).toEqual([30, 99]);
  });

  it("reads a negated cap as the cap it states", () => {
    expect(extractSlopProfile(["looking for men not older than 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men nobody older than 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men not younger than 25 and not older than 40"]).ageRange?.value).toEqual([25, 40]);
  });

  it("keeps plain bounds and the unit guards", () => {
    expect(extractSlopProfile(["looking for men over 30"]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile(["looking for women under 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men no older than 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men nobody over 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men nobody under 25 miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men not younger than 25 minutes away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men not older than 17"]).ageRange?.value).toBeUndefined();
  });
