import { describe, expect, it } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";
import { applyCorrection, readBack } from "../src/packs/love/onboard.ts";

describe("dating onboarding read-back decade age-range correction", () => {
  const profile = () => extractLoveProfile([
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
    expect(extractLoveProfile([{ text: "yes, late twenties to mid thirties", asked: "seeks" }], p).ageRange?.value).toEqual([25, 35]);
    expect(extractLoveProfile([{ text: "yes, thirties", asked: "distance" }], p).ageRange?.value).toEqual([25, 35]);
  });
});

// Append to packages/engine/test/readback-age-range-correction.integration.test.ts
describe("love onboarding suffix age bounds", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads suffix caps like their prefix twins", () => {
    expect(extractLoveProfile([base + "30 and under" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "30 or under" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "30 and below" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractLoveProfile([base + "30 or younger" + tail]).ageRange?.value).toEqual([18, 30]);
  });

  it("reads suffix floors like their prefix twins", () => {
    expect(extractLoveProfile([base + "25 or over" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractLoveProfile([base + "25 or above" + tail]).ageRange?.value).toEqual([25, 99]);
    expect(extractLoveProfile([base + "25 and over" + tail]).ageRange?.value).toEqual([25, 99]);
  });

  it("combines a suffix floor and cap into one range", () => {
    expect(extractLoveProfile([base + "25 or over, 30 or under" + tail]).ageRange?.value).toEqual([25, 30]);
  });

  it("leaves non-age suffix bounds unread", () => {
    expect(extractLoveProfile([base + "30 or younger dollars" + tail]).ageRange?.value).toBeUndefined();
    expect(extractLoveProfile([base + "25 or over dollars" + tail]).ageRange?.value).toBeUndefined();
  });
});
