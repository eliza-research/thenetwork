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

describe("dating onboarding proximity and be-form age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"almost 30\" and \"nearly 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "almost 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "nearly 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "nearly 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "almost 30 years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "nearly 40 years old" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "who is almost 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost 19" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([{ text: "almost 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"almost their 30th birthday\" and \"almost in their 30s\" below the boundary, not as the boundary itself", () => {
    expect(extractSlopProfile([base + "almost their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "nearly his 40th birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "almost in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "nearly in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost in their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "nearly in his 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost in their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost in their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "nearly in her early 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost in their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "almost in their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"yet to be 30\" and \"still not 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "yet to be 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to be 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "has yet to be 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to be 30 years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to be 19" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([base + "still not 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "still not 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "still isn't 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "is still not 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "still not 30 years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "still not 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"yet to be in their 30s\" and \"still not in their 30s\" below the decade, not as the decade itself", () => {
    expect(extractSlopProfile([base + "yet to be in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has yet to be in their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "yet to be in their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to be in their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "yet to be in their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "still not in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "still not in his 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "still isn't in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "still not in their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "still not in their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a stated floor and the stricter cap alongside the proximity cap", () => {
    expect(extractSlopProfile([base + "over 25, almost 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "almost 30, at least 25" + tail]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([base + "over 25, yet to be 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "still not 40, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 35, almost 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost 40, almost 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost 30, under 25" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("keeps a stated floor and the stricter cap alongside the decade proximity cap", () => {
    expect(extractSlopProfile([base + "over 25, almost in their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "almost in their 30s, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "at least 25, nearly in their 40s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "over 25, yet to be in their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "over 25, still not in their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "over 25, almost in their early to mid 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "almost in their 30s, almost in their 40s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost in their 40s, almost in their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "almost in their 40s, almost 35" + tail]).ageRange?.value).toEqual([18, 34]);
  });

  it("keeps self, excluded, future, party, and unit proximity phrases reading as before", () => {
    expect(extractSlopProfile([base + "i'm almost 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm still not 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i am yet to be 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "almost in my 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "still not in my 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone almost 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone still not 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone almost in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody almost in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody still not 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be still not 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to be almost 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my brother is almost 30" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "over 25, my brother is still not 30" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "over 25, my sister is almost in her 30s" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "almost 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "yet to be 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "still not 18" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "almost 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "almost 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "yet to be 30 months" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "still not 30 years" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "almost their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will be almost 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not almost 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "almost 30", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("keeps existing readings", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "at least 30" + tail]).ageRange?.value).toEqual([30, 99]);
  });
});
