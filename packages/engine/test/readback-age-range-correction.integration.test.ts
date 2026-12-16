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

describe("dating onboarding something-endpoint span age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads a span with a something-decade endpoint as the span it states", () => {
    expect(extractSlopProfile([base + "25 to thirty-something" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "25 to 30-something" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "thirty-something to 45" + tail]).ageRange?.value).toEqual([30, 45]);
    expect(extractSlopProfile([base + "between 25 and thirty-something" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "twenty-something to thirty-something" + tail]).ageRange?.value).toEqual([20, 39]);
  });

  it("reads decade endpoints of a something span at their decade bounds", () => {
    expect(extractSlopProfile([base + "late 20s to thirty-something" + tail]).ageRange?.value).toEqual([26, 39]);
    expect(extractSlopProfile([base + "thirty-something to early 40s" + tail]).ageRange?.value).toEqual([30, 43]);
    expect(extractSlopProfile([base + "30-something to 40s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([base + "in their 30s to forty-something" + tail]).ageRange?.value).toEqual([30, 49]);
  });

  it("pins qualified something endpoints at their decade-part bounds", () => {
    expect(extractSlopProfile([base + "25 to early thirty-something" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractSlopProfile([base + "25 to mid thirty-something" + tail]).ageRange?.value).toEqual([25, 36]);
    expect(extractSlopProfile([base + "late thirty-something to 45" + tail]).ageRange?.value).toEqual([36, 45]);
    expect(extractSlopProfile([base + "25 to early 30-something" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractSlopProfile([base + "mid 30-something to 45" + tail]).ageRange?.value).toEqual([33, 45]);
    expect(extractSlopProfile([base + "early twenty-something to late thirty-something" + tail]).ageRange?.value).toEqual([20, 39]);
    expect(extractSlopProfile([base + "late twenty-something to early thirty-something" + tail]).ageRange?.value).toEqual([26, 33]);
  });

  it("keeps mention order between a something span and other mentions", () => {
    expect(extractSlopProfile([base + "in their 40s, 25 to thirty-something" + tail]).ageRange?.value).toEqual([25, 39]);
    expect(extractSlopProfile([base + "25 to thirty-something, in their 40s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "thirty-something to 45, 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
  });

  it("ignores suppressed and reversed something spans and keeps number-decade spans unchanged", () => {
    expect(extractSlopProfile([base + "not 25 to thirty-something" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "thirty-something to 25" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "25 to early 30s" + tail]).ageRange?.value).toEqual([25, 33]);
  });
});
