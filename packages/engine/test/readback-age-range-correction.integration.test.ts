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

describe("dating onboarding bounds after a standing age range", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("narrows a standing range by a bound stated after it", () => {
    expect(extractSlopProfile([base + "in their 30s, over 35" + tail]).ageRange?.value).toEqual([36, 39]);
    expect(extractSlopProfile([base + "25 to 35, at least 30" + tail]).ageRange?.value).toEqual([30, 35]);
    expect(extractSlopProfile([base + "25 to 35, under 30" + tail]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([base + "in their 30s, under 35" + tail]).ageRange?.value).toEqual([30, 34]);
    expect(extractSlopProfile([base + "25 to 35, at least 28, under 33" + tail]).ageRange?.value).toEqual([28, 32]);
  });

  it("narrows every range form, not only numeric pairs", () => {
    expect(extractSlopProfile([base + "late 20s to mid 30s, over 30" + tail]).ageRange?.value).toEqual([31, 36]);
    expect(extractSlopProfile([base + "25 to early 30s, at least 28" + tail]).ageRange?.value).toEqual([28, 33]);
    expect(extractSlopProfile([base + "30s or 40s, over 45" + tail]).ageRange?.value).toEqual([46, 49]);
    expect(extractSlopProfile([base + "in their 30s, 35+" + tail]).ageRange?.value).toEqual([35, 39]);
    expect(extractSlopProfile([base + "around 30, over 32" + tail]).ageRange?.value).toEqual([33, 33]);
  });

  it("lets a later bound that empties the range replace it, like a new sentence does", () => {
    expect(extractSlopProfile([base + "25 to 35, over 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "25 to 35, 40+" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "in their 30s, over 39" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "25 to 35. over 40." + tail]).ageRange?.value).toEqual([41, 99]);
  });

  it("keeps mention order: earlier bounds are superseded and unusable bounds change nothing", () => {
    expect(extractSlopProfile([base + "over 40, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "over 30, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "over 30, in their 30s, under 35" + tail]).ageRange?.value).toEqual([30, 34]);
    expect(extractSlopProfile([base + "25 to 35, over 20" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "25 to 35, under 10" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "25 to 35, over 40, under 30" + tail]).ageRange?.value).toEqual([25, 35]);
  });
});
