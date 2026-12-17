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

describe("dating onboarding countdown, doorstep, and past-decade age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"counting down to their 30s\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "counting down to their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "counting down the days to their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "weeks until their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "a few months away from their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "weeks away from their late 30s" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "counting down to their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "over 25, counting down to their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "counting down to their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"on the doorstep of 30\" and \"not far from their 30th birthday\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "on the doorstep of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the doorstep of their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the doorstep of thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the doorstep of their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not far from their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not far from turning thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "over 25, on the doorstep of 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "on the doorstep of 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"made it past their 30s\" as the ages above the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "made it past their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "past their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "well past their 20s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "past their early 30s" + tail]).ageRange?.value).toEqual([34, 99]);
    expect(extractSlopProfile([base + "under 50, made it past their 30s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([{ text: "made it past their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([40, 99]);
  });

  it("leaves self, third-party, waived, negated, excluded, and party phrases unread", () => {
    expect(extractSlopProfile([base + "don't want anyone counting down to their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is counting down to his 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be on the doorstep of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "counting down to their 30s party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone on the doorstep of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is on the doorstep of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "on the doorstep of 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not far from 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});

describe("review regressions", () => {
  it("keeps the stated floor of a full range beside a countdown cap", () => {
    const text = "Looking for men 25 to 29, counting down to their 30s";
    expect(extractSlopProfile([text]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile(["Looking for men 25 to 35, counting down to their 30s"]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile(["Looking for men 25 to 35, on the doorstep of 30"]).ageRange?.value).toEqual([25, 29]);
  });

  it("applies an affirmed spelled doorstep read-back correction", () => {
    const before = extractSlopProfile([
      "I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles, something casual.",
    ]);
    const after = applyCorrection(before, "yes, on the doorstep of thirty");
    expect({
      ageRange: after.ageRange?.value,
      confirmed: after.confirmed,
      matchable: after.matchable,
    }).toEqual({ ageRange: [18, 29], confirmed: false, matchable: false });
    const decade = applyCorrection(before, "yes, on the doorstep of their 30s");
    expect(decade.ageRange?.value).toEqual([18, 29]);
    expect(decade.confirmed).toBe(false);
  });

  it("reads the doorstep cap for a sought partner", () => {
    const text = "Looking for a partner on the doorstep of 30";
    expect(extractSlopProfile([text]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile(["Looking for a partner, on the doorstep of 30"]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile(["Looking for men, my partner is on the doorstep of 30"]).ageRange?.value).toBeUndefined();
  });

  it("states no range when bounds contradict a countdown or past-decade phrase", () => {
    const base = "I'm a woman, 30, zip 11211, looking for men ";
    const tail = ", within 10 miles, something casual.";
    expect(extractSlopProfile([base + "over 35, counting down to their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "under 30, made it past their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 35, on the doorstep of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, counting down to their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "under 50, made it past their 30s" + tail]).ageRange?.value).toEqual([40, 49]);
  });
});
