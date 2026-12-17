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

describe("dating onboarding spelled age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads spelled number-and-decade ranges like their digit twins", () => {
    expect(extractSlopProfile([base + "twenty-five to 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "twenty-five to early 30s" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractSlopProfile([base + "twenty-five to thirties" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "twenty to 30s" + tail]).ageRange?.value).toEqual([20, 39]);
    expect(extractSlopProfile([base + "thirty to 40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "twenty-five through 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "late 20s to thirty-five" + tail]).ageRange?.value).toEqual([26, 35]);
    expect(extractSlopProfile([base + "twenties to thirty-five" + tail]).ageRange?.value).toEqual([20, 35]);
    expect(extractSlopProfile([base + "early thirties to forty-five" + tail]).ageRange?.value).toEqual([30, 45]);
    expect(extractSlopProfile([base + "mid 30s to forty-five" + tail]).ageRange?.value).toEqual([33, 45]);
    expect(extractSlopProfile([{ text: "twenty-five to 30s", asked: "ageRange" }]).ageRange?.value).toEqual([25, 39]);
  });

  it("reads spelled pairs like their digit twins", () => {
    expect(extractSlopProfile([base + "twenty-five to thirty-five" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "twenty to forty" + tail]).ageRange?.value).toEqual([20, 40]);
    expect(extractSlopProfile([base + "between twenty-five and thirty-five" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "twenty-five to thirty-five", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([{ text: "thirty-five to twenty-five", asked: "ageRange" }]).ageRange?.value).toEqual([25, 35]);
  });

  it("keeps digit ranges, unit tails, negations, and non-range spelled mentions unchanged", () => {
    expect(extractSlopProfile([base + "25 to 30s" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "late 20s to 35" + tail]).ageRange?.value).toEqual([26, 35]);
    expect(extractSlopProfile([base + "25-35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "twenty-five to 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "not twenty-five to 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "twenty-five and thirty-five" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "thirty-five to twenty-five" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "twenty-five to thirty-five miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "twenty-five to thirty-five years ago" + tail]).ageRange?.value).toBeUndefined();
  });
});
