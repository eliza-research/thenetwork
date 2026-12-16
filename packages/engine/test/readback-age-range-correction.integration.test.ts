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

describe("dating onboarding short-of-decade and shy-of-turning age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"short of their 30s\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "short of their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "just short of their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "a few months short of their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "short of their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "short of their early 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "short of their late 30s" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "short of their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "over 25, short of their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "short of their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"shy of turning 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "shy of turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "just shy of turning thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "a few months shy of turning 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "shy of turning twenty-five" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "over 25, shy of turning 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "shy of turning 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("leaves self, third-party, waived, excluded, and party phrases unread", () => {
    expect(extractSlopProfile([base + "don't want anyone short of their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is short of his 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be short of their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "short of their 30s party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone shy of turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is shy of turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "shy of turning 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});
