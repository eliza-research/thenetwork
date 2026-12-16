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

describe("dating onboarding before-reaching age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"before reaching 30\" and its verb siblings as the ages below the number", () => {
    expect(extractSlopProfile([base + "before reaching 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before hitting 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before passing forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before crossing 35" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "before they reach 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before she hits 35" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "before getting to 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before making it to 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching the age of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before reaching 19" + tail]).ageRange?.value).toEqual([18, 18]);
  });

  it("reads \"before reaching their 30s\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "before reaching their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before entering their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before reaching their late 30s" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "before reaching their twenties" + tail]).ageRange?.value).toEqual([18, 19]);
    expect(extractSlopProfile([base + "before they reach their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before they reach 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile(["I'm looking for men before they reach their 30s."]).ageRange?.value).toEqual([18, 29]);
  });

  it("merges a before-reaching cap with a stated bound instead of widening past it", () => {
    expect(extractSlopProfile([base + "over 25, before reaching 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "before reaching 30, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "before reaching their 30s, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "under 50, before reaching 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "someone my age who is before reaching 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile(["I'm looking for men aged 25-35, before reaching 30."]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([base + "aged 25-35, before reaching their 30s" + tail]).ageRange?.value).toEqual([25, 29]);
  });

  it("records no range when a before-reaching cap contradicts a stated bound or range", () => {
    expect(extractSlopProfile([base + "over 40, before reaching their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "aged 45-55, before reaching their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "aged 45-55, before reaching 30" + tail]).ageRange?.value).toBeUndefined();
  });

  it("keeps self, third-party, excluded, future, party, temporal, and unit before-reaching phrases reading as before", () => {
    expect(extractSlopProfile([base + "my sister is before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my coworker is before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i am before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will be before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone before reaching 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 30 June" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 30/06" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching 30 days" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister is before reaching their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone before reaching their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm looking for men. I'll try dating again before reaching 30."]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'll be looking for men before reaching 30."]).ageRange?.value).toEqual([18, 29]);
  });
});
