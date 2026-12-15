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

describe("dating onboarding negated pair ranges with an attached bound flip to the side they keep", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("flips a negated pair with an older tail to the ages below the pair", () => {
    expect(extractSlopProfile([base + "must not ever be 25 to 30 or older" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "nobody's 25 to 30 or older" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "must not ever be 25 to early 30s or older" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "must not ever be late 20s to 35 or older" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(readBack(extractSlopProfile([base + "must not ever be 25 to 30 or older" + tail]))).toContain("up to 24");
  });

  it("flips a negated pair with a younger tail to the ages above the pair", () => {
    expect(extractSlopProfile([base + "must not ever be 25 to 30 or younger" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "nobody's 30 to 40 or younger" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(readBack(extractSlopProfile([base + "must not ever be 25 to 30 or younger" + tail]))).toContain("31+");
  });

  it("tightens the flipped side against other bounds and reads no range when the excluded range covers every age", () => {
    expect(extractSlopProfile([base + "must not ever be 25 to 30 or older but at least 20" + tail]).ageRange?.value).toEqual([20, 24]);
    expect(extractSlopProfile([base + "must not ever be 25 to 30 or younger but 50 max" + tail]).ageRange?.value).toEqual([31, 50]);
    expect(extractSlopProfile([base + "must not ever be 18 to 30 or older" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not ever be 40 to 99 or younger" + tail]).ageRange?.value).toBeUndefined();
  });

  it("composes two negated ranges and tightens a range stated before the exclusion", () => {
    expect(extractSlopProfile([base + "must not ever be 25 to 30 or younger and must not ever be 60 to 70 or older" + tail]).ageRange?.value).toEqual([31, 59]);
    expect(extractSlopProfile([base + "must not ever be 25 to 30 or older and must not ever be 40 to 50 or older" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "20 to 40, must not ever be 25 to 30 or older" + tail]).ageRange?.value).toEqual([20, 24]);
    expect(extractSlopProfile([base + "must not ever be 25 to 30 or older, 20 to 40" + tail]).ageRange?.value).toEqual([20, 24]);
    expect(extractSlopProfile([base + "30 to 40, must not ever be 25 to 30 or older" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "25 to 30, must not ever be 18 to 30 or older" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "late 20s to 35, must not ever be 25 to 30 or older" + tail]).ageRange?.value).toBeUndefined();
  });

  it("keeps plain and positive ranges reading as before", () => {
    expect(extractSlopProfile([base + "25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile([base + "must be 25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile(["looking for women 40 to 25"]).ageRange?.value).toBeUndefined();
  });
});
