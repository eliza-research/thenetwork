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

describe("dating onboarding spelled exactly/only exact age range", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads an exactly/only spelled exact age as the single-age range it states, like its digit twin", () => {
    expect(extractSlopProfile([base + "exactly thirty-five" + tail]).ageRange?.value).toEqual([35, 35]);
    expect(extractSlopProfile([base + "who are exactly thirty" + tail]).ageRange?.value).toEqual([30, 30]);
    expect(extractSlopProfile([base + "only twenty-eight" + tail]).ageRange?.value).toEqual([28, 28]);
    expect(extractSlopProfile([{ text: "exactly forty", asked: "ageRange" }]).ageRange?.value).toEqual([40, 40]);
    expect(extractSlopProfile([{ text: "only thirty", asked: "ageRange" }]).ageRange?.value).toEqual([30, 30]);
  });

  it("keeps self statements, units, negations, and wider readings unchanged", () => {
    expect(extractSlopProfile(["i am only thirty"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["i'm exactly thirty"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "exactly thirty miles away" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not exactly thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "exactly seventeen" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "exactly thirty to forty" + tail]).ageRange?.value).not.toEqual([30, 30]);
    expect(extractSlopProfile([base + "25-35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "around 30" + tail]).ageRange?.value).toEqual([27, 33]);
  });

  it("does not create an age preference from a count noun, and keeps a spelled floor open-ended", () => {
    expect(extractSlopProfile(["I have exactly thirty photos, and I'm looking for men."]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "exactly thirty photos" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["Looking for men exactly thirty or older."]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile(["Looking for men exactly 30 or older."]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "at least thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "exactly thirty-five years old" + tail]).ageRange?.value).toEqual([35, 35]);
  });
});
