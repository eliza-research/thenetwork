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

// Append to packages/engine/test/readback-age-range-correction.integration.test.ts
// (ported from purged #17278; extractSlopProfile -> extractLoveProfile for the love pack)
describe("love onboarding numeric before age bounds", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"before 30\" as the ages below 30", () => {
    expect(extractLoveProfile([base + "before 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "before 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractLoveProfile([base + "before 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractLoveProfile([base + "before age 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "before the age of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([{ text: "before 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("combines with other bounds and reads age-qualified forms", () => {
    expect(extractLoveProfile([base + "before 30 years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "well before 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "before 30, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractLoveProfile([base + "over 25, before 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractLoveProfile([base + "before 40, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("leaves temporal \"before\" phrases unread", () => {
    expect(extractLoveProfile([base + "before 30 june" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "before 30 days" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "before 30/06" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "before 12:30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "before 30 minutes" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "before 30 years" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "before 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "before june 30" + tail]).ageRange?.value).toBeUndefined();
  });

  it("keeps excluded \"before\" phrases and existing bounds reading as before", () => {
    expect(extractLoveProfile([base + "must not be before 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "nobody before 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "don't want anyone before 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "doesn't have to be before 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "not yet 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractLoveProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});
