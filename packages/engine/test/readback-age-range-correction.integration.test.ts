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

describe("dating onboarding had-birthday age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"has had their 30th birthday\" and \"has turned 30\" as the ages from the number up", () => {
    expect(extractSlopProfile([base + "has had their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has had their 40th birthday" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "already had their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has already had her 35th birthday" + tail]).ageRange?.value).toEqual([35, 99]);
    expect(extractSlopProfile([base + "has celebrated his 40th birthday" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has had their 21st birthday" + tail]).ageRange?.value).toEqual([21, 99]);
    expect(extractSlopProfile([base + "has turned 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "already turned 40" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "turned 30 already" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "who has turned 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([{ text: "has turned 30", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("keeps a stated cap and the stricter floor alongside the attainment floor", () => {
    expect(extractSlopProfile([base + "has turned 30, under 40" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 40, has turned 30" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "has had their 30th birthday, under 35" + tail]).ageRange?.value).toEqual([30, 34]);
    expect(extractSlopProfile([base + "has turned 30, at least 25" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "over 25, has had their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has turned 25, has turned 30" + tail]).ageRange?.value).toEqual([30, 99]);
  });

  it("keeps self, excluded, negated, party, and unit attainment phrases reading as before", () => {
    expect(extractSlopProfile([base + "has had my 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i have had a 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i turned 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who has turned 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one who has had their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't turned 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has had their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has turned 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has turned 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "turned 30", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("keeps existing readings and stricter stated floors", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "at least 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has turned 25, at least 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "turning 30" + tail]).ageRange?.value).toBeUndefined();
  });
});

