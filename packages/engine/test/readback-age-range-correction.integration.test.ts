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

describe("dating onboarding exact ages and negated qualified age gaps", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads an explicitly exact age gap as the single age it states", () => {
    expect(extractSlopProfile([base + "exactly 5 years older than me" + tail]).ageRange?.value).toEqual([35, 35]);
    expect(extractSlopProfile([base + "5 years older than me exactly" + tail]).ageRange?.value).toEqual([35, 35]);
    expect(extractSlopProfile([base + "exactly five years younger than me" + tail]).ageRange?.value).toEqual([25, 25]);
    expect(extractSlopProfile([base + "exactly my age" + tail]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile([base + "my exact age" + tail]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile([base + "exactly the same age as me" + tail]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile([base + "exactly 5 years older than me but under 40" + tail]).ageRange?.value).toEqual([35, 35]);
    expect(extractSlopProfile([base + "5 years older than me" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not exactly 5 years older than me" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be exactly 5 years older than me" + tail]).ageRange?.value).toBeUndefined();
  });

  it("reads an explicitly exact numeric age as the single age it states", () => {
    expect(extractSlopProfile(["looking for men exactly 30"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men only 30"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men exactly thirty"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men someone who is exactly 30"]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile(["looking for men exactly 25 to 40"]).ageRange?.value).toEqual([25, 40]);
    expect(extractSlopProfile(["looking for men exactly 30 miles"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm exactly 30"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["exactly 30 photos"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men exactly 30 photos"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["exactly thirty photos"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["exactly 30 dogs"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["exactly 30 messages"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men exactly 30+"]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile(["looking for men exactly 30 single"]).ageRange?.value).toEqual([30, 30]);
  });

  it("flips negated qualified gaps and long subject directions", () => {
    expect(extractSlopProfile([base + "must not be at least 5 years older than me" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "can't be at least 5 years younger than me" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "should not be more than 5 years older than me" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "no one at least 5 years older than me" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "nobody more than 5 years older than me" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "no one should ever be older than me" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "nobody is allowed to be younger than me" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "no one should ever be within 5 years of my age" + tail]).ageRange?.value).toBeUndefined();
  });
});
