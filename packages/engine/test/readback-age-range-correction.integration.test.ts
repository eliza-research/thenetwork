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

describe("dating onboarding birthday-yet age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"hasn't had their 30th birthday yet\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "hasn't had their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't had their 40th birthday yet" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "haven't had their 25th birthday yet" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "has not had her 35th birthday yet" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "hasn't yet had their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet had their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has yet to have their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to have their 40th birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "hasn't had a 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't had their 21st birthday yet" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "who haven't had their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([{ text: "hasn't had their 30th birthday yet", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a stated floor and the stricter cap alongside the birthday cap", () => {
    expect(extractSlopProfile([base + "over 25, hasn't had their 30th birthday yet" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "hasn't had their 40th birthday yet, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "at least 25 and hasn't had their 35th birthday yet" + tail]).ageRange?.value).toEqual([25, 34]);
    expect(extractSlopProfile([base + "under 35, hasn't had their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't had their 40th birthday yet, hasn't had their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps self, excluded, party, and unit birthday phrases reading as before", () => {
    expect(extractSlopProfile([base + "hasn't had my 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i haven't had a 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who hasn't had their 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one who hasn't had their 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't had their 18th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't had their 30th birthday party yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my brother hasn't had his 30th birthday yet" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "over 25, my sister hasn't had her 35th birthday yet" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "who hasn't had his 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't had their 30th birthday yet degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't had their 30th birthday yet miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "not yet had a 30th birthday", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("keeps existing readings and stricter stated caps", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "under 25, hasn't had their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "25 max, hasn't had their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "has had their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
  });
});
