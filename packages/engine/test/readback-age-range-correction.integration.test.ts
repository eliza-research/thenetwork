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

describe("dating onboarding bound-qualified age ranges", () => {
  it("widens a stated pair on the side its trailing bound names", () => {
    expect(extractSlopProfile(["looking for men 25 to 30 or older"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women 25 to 30 and up"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men 25-30+"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women 25 to 30 or younger"]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile(["looking for men 25 to 30 or under"]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile(["looking for men 25 to early 30s or older"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for women late 20s to 35 or older"]).ageRange?.value).toEqual([26, 99]);
  });

  it("reads bound-qualified pair endpoints as the limits they state", () => {
    expect(extractSlopProfile(["looking for women 25 to under 40"]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile(["looking for women 25 to below 40"]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile(["looking for women between 25 and under 40"]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile(["looking for men over 25 to 40"]).ageRange?.value).toEqual([26, 40]);
    expect(extractSlopProfile(["looking for men older than 25 to 40"]).ageRange?.value).toEqual([26, 40]);
    expect(extractSlopProfile([{ text: "25 to under 40", asked: "ageRange" }]).ageRange?.value).toEqual([25, 39]);
  });

  it("refuses a qualified pair whose endpoints cross instead of swapping them", () => {
    // "over 40 to under 25" states lo 41 and hi 24; swapping would
    // discard the strictness both qualifiers stated and read back a
    // range nobody asked for, so the crossed qualified pair is
    // refused even when ageRange was asked (the plain reversed pair
    // keeps its asked-only swap).
    expect(extractSlopProfile([{ text: "over 40 to under 25", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "over 40 to under 41", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men over 40 to under 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "over 25 to under 40", asked: "ageRange" }]).ageRange?.value).toEqual([26, 39]);
  });

  it("reads the widened and qualified ranges back as stated", () => {
    expect(readBack(extractSlopProfile(["looking for men 25 to 30 or older"]))).toContain("25+");
    expect(readBack(extractSlopProfile(["looking for women 25 to 30 or younger"]))).toContain("up to 30");
    expect(readBack(extractSlopProfile(["looking for women 25 to under 40"]))).toContain("25-39");
  });

  it("keeps plain pairs, units, and reversed pairs unchanged", () => {
    expect(extractSlopProfile(["looking for women 25 to 30"]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile(["looking for women 25 to 30 or so"]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile(["looking for men 25 to 40 miles away"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for women 40 to 25"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men at least 25 to 40"]).ageRange?.value).toEqual([25, 40]);
  });
});
