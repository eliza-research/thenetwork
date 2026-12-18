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

describe("dating onboarding spelled single-digit own ages", () => {
  const tail = ", woman, zip 11211, looking for men 25-35, within 10 miles, something casual.";

  it("reads a spelled one-nine own age like its digit twin", () => {
    expect(extractLoveProfile(["I'm nine" + tail]).age?.value).toBe(9);
    expect(extractLoveProfile(["I'm nine years old" + tail]).age?.value).toBe(9);
    expect(extractLoveProfile(["I'm five" + tail]).age?.value).toBe(5);
    expect(extractLoveProfile(["I just turned nine" + tail]).age?.value).toBe(9);
    expect(extractLoveProfile(["I'm a nine year old" + tail]).age?.value).toBe(9);
    expect(extractLoveProfile(["I'm eight and a half" + tail]).age?.value).toBe(8);
  });

  it("keeps digit twins identical and non-age one-nine phrases unread", () => {
    expect(extractLoveProfile(["I'm 9" + tail]).age?.value).toBe(9);
    expect(extractLoveProfile(["I'm 9 years old" + tail]).age?.value).toBe(9);
    expect(extractLoveProfile(["I'm 30" + tail]).age?.value).toBe(30);
    expect(extractLoveProfile(["I'm thirty" + tail]).age?.value).toBe(30);
    expect(extractLoveProfile(["I'm one of those people" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm one year sober" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm two weeks clean" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm nine months sober" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["I'm seven feet tall" + tail]).age?.value).toBeUndefined();
  });
  it("reads spelled one-nine birthday frames like their digit twins", () => {
    expect(extractLoveProfile(["almost nine" + tail]).age?.value).toBe(8);
    expect(extractLoveProfile(["almost 9" + tail]).age?.value).toBe(8);
    expect(extractLoveProfile(["turning nine" + tail]).age?.value).toBe(8);
    expect(extractLoveProfile(["turning 9" + tail]).age?.value).toBe(8);
    expect(extractLoveProfile(["nearly eight" + tail]).age?.value).toBe(7);
    expect(extractLoveProfile(["I'm nine next month" + tail]).age?.value).toBe(8);
    expect(extractLoveProfile(["I'm 9 next month" + tail]).age?.value).toBe(8);
    expect(extractLoveProfile(["I'll be nine in June" + tail]).age?.value).toBe(8);
    expect(extractLoveProfile(["I turn nine next week" + tail]).age?.value).toBe(8);
  });

  it("keeps distant and non-age birthday frames unread in both spellings", () => {
    expect(extractLoveProfile(["turning nine in two years" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["turning 9 in two years" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["turning thirty-five in two years" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["turning thirty five in two years" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["almost nine minutes" + tail]).age?.value).toBeUndefined();
    expect(extractLoveProfile(["almost 9 minutes" + tail]).age?.value).toBeUndefined();
  });
});
