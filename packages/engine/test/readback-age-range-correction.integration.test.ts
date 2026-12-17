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

describe("dating onboarding spelled bare age-range answers", () => {
  it("reads a spelled or mixed bare pair as the range it states, like its digit twin", () => {
    expect(extractSlopProfile([{ text: "twenty-five thirty-five", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "twenty five thirty five", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "25 thirty-five", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "twenty-five 35", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "thirty forty", asked: "ageRange" }]).ageRange?.value).toEqual([30, 40]);
    expect(extractSlopProfile([{ text: "fifteen twenty", asked: "ageRange" }]).ageRange?.value).toEqual([18, 20]);
  });

  it("keeps digit pairs, reversals, units, and answers to other questions unchanged", () => {
    expect(extractSlopProfile([{ text: "25 35", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "thirty-five twenty-five", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "ten fifteen", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "twenty-five thirty-five miles", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "twenty-five", asked: "ageRange" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([{ text: "twenty-five thirty-five", asked: "distance" }]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["twenty-five thirty-five"]).ageRange?.value).toBeUndefined();
  });
});
