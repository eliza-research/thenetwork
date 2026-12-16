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

describe("dating onboarding passed-birthday age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"has passed their 30th birthday\" and \"past their 30th birthday\" as the ages from the number up", () => {
    expect(extractSlopProfile([base + "has passed their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has passed their 40th birthday" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "already passed their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has already passed her 35th birthday" + tail]).ageRange?.value).toEqual([35, 99]);
    expect(extractSlopProfile([base + "passed his 40th birthday" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has passed their 21st birthday" + tail]).ageRange?.value).toEqual([21, 99]);
    expect(extractSlopProfile([base + "has passed their 18th birthday" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "passed their 30th birthday already" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "who has passed their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has passed a 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "past their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "is past their 40th birthday" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "well past their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "is well past her 35th birthday" + tail]).ageRange?.value).toEqual([35, 99]);
    expect(extractSlopProfile([{ text: "has passed their 30th birthday", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("reads \"hasn't passed their 30th birthday yet\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "hasn't passed their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't passed their 40th birthday yet" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "haven't passed their 25th birthday yet" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "has not passed her 35th birthday yet" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "hasn't yet passed their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet passed their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has yet to pass their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to pass their 40th birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "hasn't passed a 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't passed their 21st birthday yet" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "hasn't passed their 19th birthday yet" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([{ text: "hasn't passed their 30th birthday yet", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps a stated bound and the stricter bound alongside the passed-birthday bound", () => {
    expect(extractSlopProfile([base + "has passed their 30th birthday, under 40" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 40, has passed their 30th birthday" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "past their 30th birthday, under 40" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "has passed their 30th birthday, at least 25" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "over 25, has passed their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has passed their 25th birthday, has passed their 30th birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "over 25, hasn't passed their 30th birthday yet" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "hasn't passed their 40th birthday yet, at least 30" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 35, hasn't passed their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't passed their 40th birthday yet, hasn't passed their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't passed their 30th birthday yet, under 40" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("keeps self, excluded, future, party, and unit passed-birthday phrases reading as before", () => {
    expect(extractSlopProfile([base + "has passed my 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i have passed a 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't passed my 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i haven't passed a 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who has passed their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one who has passed their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who hasn't passed their 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't passed their 18th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has passed their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't passed their 30th birthday party yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "past their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has passed their 30th birthday miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't passed their 30th birthday yet degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my brother has passed his 30th birthday" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "over 25, my sister hasn't passed her 35th birthday yet" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "over 25, my brother is past his 30th birthday" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "before they have passed their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will have passed their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not have passed their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to have passed their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "passing their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not past their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "isn't past their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has passed their thirtieth birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't passed their thirtieth birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "passed a 30th birthday", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("keeps existing readings and the numeric passed bound with its own semantics", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "at least 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "under 25, hasn't passed their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "has passed their 25th birthday, at least 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has had their 30th birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has turned 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "hasn't had their 30th birthday yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has passed 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "past 30" + tail]).ageRange?.value).toBeUndefined();
  });
});
