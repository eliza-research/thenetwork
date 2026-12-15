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

describe("dating onboarding verb-negated decade age-range tails", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads a verb-excluded decade tail as the side it keeps", () => {
    expect(extractSlopProfile([base + "don't want anyone in their 30s or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "don't want anyone in their 30s or younger" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "won't date anyone in their 30s or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "never date anyone in their thirties or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not into men in their 30s or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "no guys in their 30s or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "never anyone in their 30s or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "anyone except men in their 30s or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "don't want anyone in their 30s or older", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
    expect(readBack(extractSlopProfile([base + "don't want anyone in their 30s or younger" + tail]))).toContain("40+");
    expect(readBack(extractSlopProfile([base + "don't want anyone in their 30s or older" + tail]))).toContain("up to 29");
  });

  it("reads a verb-excluded decade pair, decade range, or number-to-decade tail as the side it keeps", () => {
    expect(extractSlopProfile([base + "don't want anyone in their early to late 30s or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "don't want anyone in their late 20s to mid 30s or younger" + tail]).ageRange?.value).toEqual([37, 99]);
    expect(extractSlopProfile([base + "don't want anyone in their 30s to 40s or younger" + tail]).ageRange?.value).toEqual([50, 99]);
    expect(extractSlopProfile([base + "don't want anyone 25 to early 30s or older" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "don't want anyone late 20s to 35 or older" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "don't want anyone late 20s to 35 or younger" + tail]).ageRange?.value).toEqual([36, 99]);
  });

  it("reads an excluded 30-something tail as the side it keeps", () => {
    expect(extractSlopProfile([base + "don't want anyone 30-something or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "must not ever be 30-something or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "nobody's thirty-something or younger" + tail]).ageRange?.value).toEqual([40, 99]);
  });

  it("keeps a real bound stated beside a verb-excluded decade tail and tightens an earlier range", () => {
    expect(extractSlopProfile([base + "don't want anyone in their 30s or older but at least 20" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "don't want anyone in their 20s or younger but 50 max" + tail]).ageRange?.value).toEqual([30, 50]);
    expect(extractSlopProfile([base + "20 to 40, don't want anyone in their 30s or older" + tail]).ageRange?.value).toEqual([20, 29]);
  });

  it("reads a plain verb-excluded decade as no age range", () => {
    expect(extractSlopProfile([base + "don't want anyone in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone in their early to late 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone in their 90s or younger" + tail]).ageRange?.value).toBeUndefined();
  });

  it("keeps positive and plain decade ranges reading as before", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "early to late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
  });
});
