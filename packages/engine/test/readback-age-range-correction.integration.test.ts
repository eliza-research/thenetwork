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

describe("dating onboarding decade comparative prefixes", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("caps a decade at its end on no-older-than, up-to, and not-over prefixes", () => {
    expect(extractSlopProfile([base + "no older than 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "up to 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "up to thirties" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "not over 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "nobody over 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "no older than late 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "no older than 40s" + tail]).ageRange?.value).toEqual([18, 49]);
    expect(extractSlopProfile([base + "no older than early to late 30s" + tail]).ageRange?.value).toEqual([18, 39]);
  });

  it("stops below a decade on under, younger-than, and below prefixes", () => {
    expect(extractSlopProfile([base + "under 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "younger than 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "below 30s" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("floors a decade on no-younger-than and not-under prefixes, and starts above it on older-than", () => {
    expect(extractSlopProfile([base + "no younger than 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "not under 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "no younger than late 30s" + tail]).ageRange?.value).toEqual([36, 99]);
    expect(extractSlopProfile([base + "older than 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "older than 20s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "older than 90s" + tail]).ageRange?.value).toBeUndefined();
  });

  it("keeps plain, negated, self, digit-bound, and unit-bound readings unchanged", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "late 30s" + tail]).ageRange?.value).toEqual([36, 39]);
    expect(extractSlopProfile([base + "30s to 40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "not 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["i am in my 30s"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no older than 35" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "up to 35" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "up to 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "not up to 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});
