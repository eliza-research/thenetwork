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

describe("dating onboarding pre-birthday approach age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"just short of 30\" and its spelled siblings as the ages below the number", () => {
    expect(extractSlopProfile([base + "just short of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "short of thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "a few months short of 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "short of twenty-five" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "just short of their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "short of their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "short of her twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "just short of turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "just short of 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"counting down to their thirtieth birthday\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "counting down to their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "counting down to their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "counting down to 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "counting down to thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "counting down the days until their 32nd birthday" + tail]).ageRange?.value).toEqual([18, 31]);
    expect(extractSlopProfile([base + "counting down to turning 40" + tail]).ageRange?.value).toEqual([18, 39]);
  });

  it("reads \"weeks until they turn 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "3 weeks until their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "days until their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "weeks until they turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "a few days until they turn thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "2 months until turning 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([{ text: "weeks until they turn 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("merges a pre-birthday approach cap with a stated bound instead of widening past it", () => {
    expect(extractSlopProfile([base + "over 25, just short of 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "over 25, counting down to their 30th birthday" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "under 35, weeks until they turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "under 25, just short of 30" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("keeps self, third-party, future, waived, negated, excluded, party, and unit approach phrases reading as before", () => {
    expect(extractSlopProfile([base + "i'm just short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is counting down to his 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister is a few weeks until her thirtieth birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will be counting down to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be short of thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone just short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "just short of their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "counting down to 30 seconds" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "just short of 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "counting down from 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my brother is just short of 30" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([{ text: "short of a 30th birthday", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("lets a subject stated before a comma govern an approach phrase unless its own segment opens a wanted frame", () => {
    expect(extractSlopProfile(["I'm 29, just short of 30, looking for men, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 29, looking for men just short of 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile(["I'm 29, counting down to 30, looking for men, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 29, looking for men counting down to 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
  });
});
