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

describe("dating onboarding spelled stated ages", () => {
  const tail = ", woman, zip 11211, looking for men 25-35, within 10 miles, something casual.";

  it("reads a spelled stated age like its digit twin", () => {
    expect(extractLoveProfile(["Thirty years old" + tail]).age?.value).toBe(30);
    expect(extractLoveProfile(["hi, thirty-five years old" + tail]).age?.value).toBe(35);
    expect(extractLoveProfile(["My age is thirty" + tail]).age?.value).toBe(30);
    expect(extractLoveProfile(["age: twenty-one" + tail]).age?.value).toBe(21);
    expect(extractLoveProfile(["age is forty" + tail]).age?.value).toBe(40);
  });

  it("keeps digit stated ages and non-age spelled phrases unchanged", () => {
    expect(extractLoveProfile(["30 years old" + tail]).age?.value).toBe(30);
    expect(extractLoveProfile(["My age is 30" + tail]).age?.value).toBe(30);
    expect(extractLoveProfile(["age is thirtyish" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["my age is unknown" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["thirty years sober" + tail]).age?.value).toBeUndefined();
  });

  it("does not take a future spelled age as current", () => {
    expect(extractLoveProfile(["My age is 35 next month."]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["My age is thirty-five next month."]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["My age is THIRTY FIVE next month."]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["Thirty-five years old next month."]).age?.value).toBeUndefined();
    // The complete numeral is the age when no birthday follows: a
    // shortened tens match would read 30 here.
    expect(extractLoveProfile(["My age is thirty-five."]).age?.value).toBe(35);
    expect(extractLoveProfile(["My age is THIRTY FIVE."]).age?.value).toBe(35);
  });
});
