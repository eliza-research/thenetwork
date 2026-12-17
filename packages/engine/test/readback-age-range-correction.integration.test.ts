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

describe("dating onboarding next-birthday age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads a stated next-birthday age as the exact current age one year less", () => {
    expect(extractSlopProfile([base + "30 on their next birthday" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "who turns 30 next birthday" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile(["looking for someone who will be 40 on his next birthday"]).ageRange?.value).toEqual([39, 39]);
    expect(extractSlopProfile(["looking for women turning thirty on her next birthday"]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "who hits 50 on their next birthday" + tail]).ageRange?.value).toEqual([49, 49]);
    expect(extractSlopProfile([base + "who reaches forty-five on their next birthday" + tail]).ageRange?.value).toEqual([44, 44]);
    expect(extractSlopProfile([base + "19 on their next birthday" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([{ text: "25 next birthday", asked: "ageRange" }]).ageRange?.value).toEqual([24, 24]);
  });

  it("reads an upcoming ordinal birthday as the exact current age one year less", () => {
    expect(extractSlopProfile([base + "with a 30th birthday coming up" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile(["looking for someone with a thirtieth birthday coming up"]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile(["looking for someone with a twenty-first birthday coming up"]).ageRange?.value).toEqual([20, 20]);
    expect(extractSlopProfile(["looking for men whose next birthday is their 30th"]).ageRange?.value).toEqual([29, 29]);
  });

  it("keeps self, negated, minor, and context-free next-birthday phrases unread, and keeps mention order", () => {
    expect(extractSlopProfile(["i turn 30 on my next birthday, looking for men"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["i'm turning 30 on my next birthday"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not 30 on their next birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "18 on their next birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["turns 30 next birthday"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "with a birthday party coming up" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["i'm 29, looking for men 30 on their next birthday"]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "25 to 35, actually 30 on their next birthday" + tail]).ageRange?.value).toEqual([29, 29]);
    expect(extractSlopProfile([base + "30 on their next birthday, actually 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
  });
});
