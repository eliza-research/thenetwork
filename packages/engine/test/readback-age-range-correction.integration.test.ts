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

describe("dating onboarding decade-position age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"closing out their 20s\" and \"in the final stretch of their 30s\" as the late part of the decade, not the whole decade", () => {
    expect(extractSlopProfile([base + "closing out their 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "winding down their 30s" + tail]).ageRange?.value).toEqual([36, 39]);
    expect(extractSlopProfile([base + "wrapping up their twenties" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "finishing up their 40s" + tail]).ageRange?.value).toEqual([46, 49]);
    expect(extractSlopProfile([base + "in the final stretch of their 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "in the home stretch of their late 30s" + tail]).ageRange?.value).toEqual([38, 39]);
    expect(extractSlopProfile([base + "their 20s are winding down" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "under 40, closing out their 20s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "closing out their 20s", asked: "ageRange" }]).ageRange?.value).toEqual([26, 29]);
  });

  it("reads \"in the last year of their 20s\", \"in the first year of their 30s\", and \"in the early days of their 30s\" as the ages they name", () => {
    expect(extractSlopProfile([base + "in the last year of their 20s" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "final year of their 30s" + tail]).ageRange?.value).toEqual([39, 39]);
    expect(extractSlopProfile([base + "in the first year of their 30s" + tail]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile([base + "in the early days of their 30s" + tail]).ageRange?.value).toEqual([30, 33]);
    expect(extractSlopProfile([base + "early days of their late 20s" + tail]).ageRange?.value).toEqual([26, 27]);
  });

  it("reads \"their 20s in the rearview mirror\" and \"30 in the rearview mirror\" as the ages above the decade and number, not the decade itself", () => {
    expect(extractSlopProfile([base + "their 20s in the rearview mirror" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "their 20s behind them" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "put their 30s behind them" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "their thirties in the dust" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "under 50, their 20s in the rearview mirror" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "30 in the rearview mirror" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "thirty behind them" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "put 40 behind them" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "their 30th birthday in the rearview mirror" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "under 50, 30 in the rearview mirror" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([{ text: "their 20s in the rearview mirror", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("leaves self, third-party, waived, negated, excluded, and unit phrases unread", () => {
    expect(extractSlopProfile([base + "don't want anyone closing out their 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is closing out his 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be closing out their 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "30 in the rearview mirror degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not closing out their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("pins the self, future, waiver, possessive-subject, and party branches of the position exclusion", () => {
    expect(extractSlopProfile([base + "will be closing out their 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to be closing out their 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no need to be closing out their 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my dentist is closing out her 20s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "closing out their 20s party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 29, closing out their 20s, looking for men"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 29, looking for men closing out their 20s, within 10 miles"]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "closing out their early to mid 30s" + tail]).ageRange?.value).toEqual([34, 36]);
  });
});
