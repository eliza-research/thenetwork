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

describe("dating onboarding negated-requirement age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads a waived range or decade requirement as no age range", () => {
    expect(extractSlopProfile([base + "nobody has to be 25 to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one has to be 25 to 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody needs to be in their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be between 25 and 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be 25 to early 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to be between 25 and 30" + tail]).ageRange?.value).toBeUndefined();
  });

  it("reads a waived bound requirement as no age range", () => {
    expect(extractSlopProfile([base + "no one has to be over 40" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be under 40" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody's got to be over 40" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be 25 or younger" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be at least 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody is required to be over 40" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be around 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be over 40 and under 50" + tail]).ageRange?.value).toBeUndefined();
  });

  it("keeps a real constraint stated beside a waived requirement", () => {
    expect(extractSlopProfile([base + "nobody has to be 25 to 30, but 30 to 40 is fine" + tail]).ageRange?.value).toEqual([30, 40]);
    expect(extractSlopProfile([base + "30 to 40 is fine, but nobody has to be 25 to 30" + tail]).ageRange?.value).toEqual([30, 40]);
    expect(extractSlopProfile([base + "nobody has to be over 40 but at least 25" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([base + "nobody has to be 25 to 30, at least 35 please" + tail]).ageRange?.value).toEqual([35, 99]);
  });

  it("keeps positive requirements and plain bounds reading as before", () => {
    expect(extractSlopProfile([base + "must be 25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile([base + "has to be over 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "she has to be 25 to 30" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile([base + "must be over 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "at least 25" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "nobody has to be over 40 miles" + tail]).ageRange?.value).toBeUndefined();
  });
});
