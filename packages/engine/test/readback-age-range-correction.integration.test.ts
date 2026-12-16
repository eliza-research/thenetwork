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

describe("dating onboarding attainment age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads spelled attainment and \"made it to 30\" as the ages from the number up, and a spelled crossing as the ages above it", () => {
    expect(extractSlopProfile([base + "has reached thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has reached forty" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "just reached thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has hit thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has crossed thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "made it to 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has made it to thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has hit their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has hit their thirtieth birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([{ text: "has reached thirty", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("reads \"crossed into their 30s\" as the ages from the decade up, not the decade itself", () => {
    expect(extractSlopProfile([base + "crossed into their 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has crossed into his 40s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "crossed into their thirties" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "crossed into their late 30s" + tail]).ageRange?.value).toEqual([36, 99]);
    expect(extractSlopProfile([base + "made it into their 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([{ text: "crossed into their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("reads negated attainment as the ages below the boundary, and a negated crossing as the ages up to it", () => {
    expect(extractSlopProfile([base + "hasn't reached 30 yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't hit 30 yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to reach 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to hit thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't crossed 30 yet" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "hasn't made it to 30 yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't hit their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't crossed into their 30s yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "hasn't hit 30 yet", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a stated bound and the stricter bound alongside the attainment bound", () => {
    expect(extractSlopProfile([base + "has reached thirty, under 40" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 40, has hit thirty" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "has crossed thirty, under 40" + tail]).ageRange?.value).toEqual([31, 39]);
    expect(extractSlopProfile([base + "over 25, hasn't reached 30 yet" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "over 25, hasn't crossed 30 yet" + tail]).ageRange?.value).toEqual([26, 30]);
    expect(extractSlopProfile([base + "crossed into their 30s, under 50" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "hasn't crossed into their 30s yet, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "has reached thirty, at least 25" + tail]).ageRange?.value).toEqual([30, 99]);
  });

  it("keeps self, third-party, future, excluded, waived, party, and unit attainment phrases reading as before", () => {
    expect(extractSlopProfile([base + "i have reached thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i made it to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother has reached thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my coworker has crossed into their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my brother has reached thirty" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "will have reached thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who has reached thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who hasn't crossed into their 30s yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to have reached thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has hit thirty degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "made it to 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has hit their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "crossed into their 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([{ text: "has reached thirty", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("keeps existing readings unchanged", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "over 30" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "around 30" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "someone who has reached thirty" + tail]).ageRange?.value).toEqual([30, 99]);
  });
});
