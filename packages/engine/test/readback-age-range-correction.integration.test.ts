import { describe, expect, it } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";
import { applyCorrection, readBack } from "../src/packs/love/onboard.ts";

describe("dating onboarding read-back decade age-range correction", () => {
  const profile = () => extractLoveProfile([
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
    expect(extractLoveProfile([{ text: "yes, late twenties to mid thirties", asked: "seeks" }], p).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([{ text: "yes, thirties", asked: "distance" }], p).ageRange?.value).toEqual([25, 35]);
  });
});

describe("dating onboarding spelled age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads spelled number-and-decade ranges like their digit twins", () => {
    expect(extractLoveProfile([base + "twenty-five to 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "twenty-five to early 30s" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractLoveProfile([base + "twenty-five to thirties" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "twenty to 30s" + tail]).ageRange?.value).toEqual([20, 39]);
    expect(extractLoveProfile([base + "thirty to 40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractLoveProfile([base + "twenty-five through 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "late 20s to thirty-five" + tail]).ageRange?.value).toEqual([26, 35]);
    expect(extractLoveProfile([base + "twenties to thirty-five" + tail]).ageRange?.value).toEqual([20, 35]);
    expect(extractLoveProfile([base + "early thirties to forty-five" + tail]).ageRange?.value).toEqual([30, 45]);
    expect(extractLoveProfile([base + "mid 30s to forty-five" + tail]).ageRange?.value).toEqual([33, 45]);
    expect(extractLoveProfile([{ text: "twenty-five to 30s", asked: "ageRange" }]).ageRange?.value).toEqual([25, 39]);
  });

  it("reads spelled pairs like their digit twins", () => {
    expect(extractLoveProfile([base + "twenty-five to thirty-five" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([base + "twenty to forty" + tail]).ageRange?.value).toEqual([20, 40]);
    expect(extractLoveProfile([base + "between twenty-five and thirty-five" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([{ text: "twenty-five to thirty-five", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([{ text: "thirty-five to twenty-five", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
  });

  it("keeps digit ranges, unit tails, negations, and non-range spelled mentions unchanged", () => {
    expect(extractLoveProfile([base + "25 to 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "late 20s to 35" + tail]).ageRange?.value).toEqual([26, 35]);
    expect(extractLoveProfile([base + "25-35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([base + "twenty-five to 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractLoveProfile([base + "not twenty-five to 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractLoveProfile([base + "twenty-five and thirty-five" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "thirty-five to twenty-five" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "twenty-five to thirty-five miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "twenty-five to thirty-five years ago" + tail]).ageRange?.value).toBeUndefined();
  });

  it("aligns spelled number-and-decade separators with the spelled pair", () => {
    expect(extractLoveProfile([base + "twenty-five til 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "twenty-five till 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "twenty-five ~ 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "late 20s til thirty-five" + tail]).ageRange?.value).toEqual([26, 35]);
    expect(extractLoveProfile([base + "between twenty-five and 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractLoveProfile([base + "not twenty-five til 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractLoveProfile([base + "twenty-five til 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractLoveProfile([base + "twenty-five and 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});

describe("dating onboarding pre-birthday approach age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"just short of 30\" and its spelled siblings as the ages below the number", () => {
    expect(extractLoveProfile([base + "just short of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "short of thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "a few months short of 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractLoveProfile([base + "short of twenty-five" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractLoveProfile([base + "just short of their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "short of their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "short of her twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractLoveProfile([base + "just short of turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([{ text: "just short of 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"counting down to their thirtieth birthday\" as the ages below the number", () => {
    expect(extractLoveProfile([base + "counting down to their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "counting down to their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "counting down to 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "counting down to thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "counting down the days until their 32nd birthday" + tail]).ageRange?.value).toEqual([18, 31]);
    expect(extractLoveProfile([base + "counting down to turning 40" + tail]).ageRange?.value).toEqual([18, 39]);
  });

  it("reads \"weeks until they turn 30\" as the ages below the number", () => {
    expect(extractLoveProfile([base + "3 weeks until their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "days until their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "weeks until they turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "a few days until they turn thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "2 months until turning 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractLoveProfile([{ text: "weeks until they turn 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("merges a pre-birthday approach cap with a stated bound instead of widening past it", () => {
    expect(extractLoveProfile([base + "over 25, just short of 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractLoveProfile([base + "over 25, counting down to their 30th birthday" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractLoveProfile([base + "under 35, weeks until they turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "under 25, just short of 30" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("keeps self, third-party, future, waived, negated, excluded, party, and unit approach phrases reading as before", () => {
    expect(extractLoveProfile([base + "i'm just short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "my brother is counting down to his 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "my sister is a few weeks until her thirtieth birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "will be counting down to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "nobody has to be short of thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "not short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "don't want anyone just short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "just short of their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "counting down to 30 seconds" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "just short of 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "counting down from 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "over 25, my brother is just short of 30" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractLoveProfile([{ text: "short of a 30th birthday", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("lets a subject stated before a comma govern an approach phrase unless its own segment opens a wanted frame", () => {
    expect(extractLoveProfile(["I'm 29, just short of 30, looking for men, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm 29, looking for men just short of 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile(["I'm 29, counting down to 30, looking for men, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm 29, looking for men counting down to 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads a wanted approach cap beside a possessive that does not state the ages itself", () => {
    expect(extractLoveProfile([base + "someone my age just short of turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "men my age counting down to 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractLoveProfile([base + "someone in my area just short of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "my type of man just short of turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "his type of woman counting down to 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractLoveProfile([base + "her ideal partner counting down to 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractLoveProfile([base + "my dream husband counting down to 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractLoveProfile([base + "men like my brother just short of turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "someone like her sister counting down to 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractLoveProfile([base + "over 25, someone my age just short of 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractLoveProfile([base + "a man my age, weeks until they turn 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile(["My sister is looking for men just short of turning 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile(["My brother wants men just short of turning 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile(["I'm 29, looking for men like my brother, just short of turning 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile(["I'm looking for men, just short of turning 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile(["I'm 29, someone my age just short of 30, within 10 miles, something casual."]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a possessive subject that states the ages itself reading as no wanted cap", () => {
    expect(extractLoveProfile([base + "my sister is short of turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "her brother is counting down to 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "my coworker is just short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "my older brother is counting down to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "my brother from college is just short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "my brother wants to be just short of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "looking for men my brother is counting down to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "looking for men, my sister is counting down to 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm 29, my brother is just short of 30, looking for men, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm just short of turning 30, looking for men my age, within 10 miles, something casual."]).ageRange?.value).toBeUndefined();
  });

  it("keeps waived and future approach phrases with possessives reading as no wanted cap", () => {
    expect(extractLoveProfile([base + "someone my age doesn't have to be short of turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "men my age will be counting down to 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "her ideal partner will be counting down to 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "nobody my age has to be short of thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "my type of man doesn't have to be counting down to 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "men like my brother will be just short of turning 30" + tail]).ageRange?.value).toBeUndefined();
  });
});
