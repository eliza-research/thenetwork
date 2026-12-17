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

describe("dating onboarding slash-separated decade age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"in their 30s/40s\" as the full span both decades state", () => {
    expect(extractSlopProfile([base + "in their 30s/40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "in their 20s/30s" + tail]).ageRange?.value).toEqual([20, 39]);
    expect(extractSlopProfile([base + "in their 40s/50s" + tail]).ageRange?.value).toEqual([40, 59]);
    expect(extractSlopProfile([base + "in their 30s / 40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "in their thirties/forties" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([{ text: "30s/40s", asked: "ageRange" }]).ageRange?.value).toEqual([30, 49]);
  });

  it("keeps each slash leg's early/mid/late part", () => {
    expect(extractSlopProfile([base + "late 20s/early 30s" + tail]).ageRange?.value).toEqual([26, 33]);
    expect(extractSlopProfile([base + "early 30s/late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "mid 30s/late 40s" + tail]).ageRange?.value).toEqual([33, 49]);
    expect(extractSlopProfile([base + "early/late 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });

  it("keeps slash decades under the same guards as hyphen decades", () => {
    expect(extractSlopProfile([base + "i'm in my 30s/40s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["temperatures in the 30s/40s this week"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 40s/30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "in their 30s/40" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in their 30s-40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "in their 30s or 40s" + tail]).ageRange?.value).toEqual([30, 49]);
  });
});
