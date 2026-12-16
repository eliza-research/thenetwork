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

describe("dating onboarding made-it-to and beyond ordinal birthday age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"made it to their 30th birthday\" and its spelled siblings as the ages from the birthday's number up", () => {
    expect(extractSlopProfile([base + "made it to their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "made it to their thirtieth birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has made it to her twenty-first birthday" + tail]).ageRange?.value).toEqual([21, 99]);
    expect(extractSlopProfile([base + "has made it to his 40th birthday" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "just made it to their thirty-second birthday" + tail]).ageRange?.value).toEqual([32, 99]);
    expect(extractSlopProfile([base + "already made it to their nineteenth birthday" + tail]).ageRange?.value).toEqual([19, 99]);
    expect(extractSlopProfile([base + "made it to their 18th birthday" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([{ text: "made it to their 30th birthday", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("reads \"beyond their thirtieth birthday\" as the ages from the birthday's number up", () => {
    expect(extractSlopProfile([base + "beyond their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "beyond their thirtieth birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "well beyond her forty-second birthday" + tail]).ageRange?.value).toEqual([42, 99]);
    expect(extractSlopProfile([base + "is beyond his 25th birthday" + tail]).ageRange?.value).toEqual([25, 99]);
  });

  it("reads negated made-it-to and beyond ordinal birthdays as the ages below the birthday's number", () => {
    expect(extractSlopProfile([base + "hasn't made it to their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't made it to their thirtieth birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to make it to her twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "has yet to make it to his 40th birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "not beyond their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet beyond their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "hasn't made it to their thirtieth birthday yet", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("merges a made-it-to or beyond ordinal birthday bound with a stated bound instead of widening past it", () => {
    expect(extractSlopProfile([base + "under 50, made it to their 30th birthday" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "over 25, hasn't made it to their 32nd birthday yet" + tail]).ageRange?.value).toEqual([26, 31]);
    expect(extractSlopProfile([base + "under 50, beyond their thirtieth birthday" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "someone my age who has made it to their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
  });

  it("keeps self, third-party, future, waived, excluded, party, and unit ordinal birthday phrases reading as before", () => {
    expect(extractSlopProfile([base + "i have made it to their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister has made it to her thirtieth birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my coworker has made it to her 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will have made it to their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to have made it to their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who has made it to their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "made it to their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "beyond their thirtieth birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "made it to my 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm 29, made it to their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't made it to their 18th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my brother has made it to his 30th birthday" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([{ text: "made it to a 30th birthday", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });
});
