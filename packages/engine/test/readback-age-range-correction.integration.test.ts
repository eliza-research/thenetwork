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

describe("dating onboarding approach and decade-exit age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"staring down 30\" and \"weeks away from 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "staring down 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "staring down thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "staring down the big 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "weeks away from 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "a few weeks away from thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "3 weeks away from 35" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "days away from their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "days away from their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "staring down their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "staring down their late 30s" + tail]).ageRange?.value).toEqual([18, 35]);
  });

  it("reads \"done with their 20s\" and \"through their 20s\" as the ages from the decade's end up", () => {
    expect(extractSlopProfile([base + "done with their 20s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "through their 20s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "done with their twenties" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "all through their 20s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "done with their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "done with their late 20s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "not done with their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "halfway through their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "partway through their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "midway through their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "going through their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "part way through their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "halfway through their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "halfway through their late 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "halfway through their 20s, under 50" + tail]).ageRange?.value).toEqual([20, 29]);
  });

  it("reads the \"30 mark\" as the ages from or above the number, and its negation as the ages up to it", () => {
    expect(extractSlopProfile([base + "crossed the 30 mark" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "passed the 30 mark" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "hit the 30 mark" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "reached the thirty mark" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "crossed the 30-mark" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "past the 40 mark" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "hasn't crossed the 30 mark yet" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "hasn't hit the 30 mark yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to cross the thirty mark" + tail]).ageRange?.value).toEqual([18, 30]);
  });

  it("merges approach and exit phrases with stated bounds instead of widening past them", () => {
    expect(extractSlopProfile([base + "over 25, staring down 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "staring down 30, under 40" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "done with their 20s, under 50" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "over 25, crossed the 30 mark" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "staring down their 30s, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
  });

  it("leaves self, third-party, future, excluded, and unit approach phrases unread", () => {
    expect(extractSlopProfile([base + "i'm staring down 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister is staring down 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone staring down 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will be staring down 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "staring down 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "weeks away from 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "crossed the 30 mile mark" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "days away from their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "weeks away from turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "someone my age who is staring down 30" + tail]).ageRange?.value).toEqual([18, 29]);
  });
});
