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

describe("dating onboarding directional and floor/limit age bounds", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("resolves directional bounds against the sender's own age", () => {
    expect(extractSlopProfile([base + "my age or older" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "my age or younger" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "older than me" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "younger than me" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "at least my age" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "no older than me" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "no younger than me" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "older than me but under 40" + tail]).ageRange?.value).toEqual([31, 39]);
  });

  it("flips negated directions and reads no bound from a permission or an exact gap", () => {
    expect(extractSlopProfile([base + "must not be older than me" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "must not be younger than me" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "not my age or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "no one my age or older" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "doesn't have to be older than me" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "5 years older than me" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not my age" + tail]).ageRange?.value).toBeUndefined();
  });

  it("reads qualified year gaps against the sender's own age", () => {
    expect(extractSlopProfile([base + "at least 5 years older than me" + tail]).ageRange?.value).toEqual([35, 99]);
    expect(extractSlopProfile([base + "at least 5 years younger than me" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "more than 5 years older than me" + tail]).ageRange?.value).toEqual([36, 99]);
    expect(extractSlopProfile([base + "no more than 5 years older than me" + tail]).ageRange?.value).toEqual([30, 35]);
    expect(extractSlopProfile([base + "up to 5 years younger than me" + tail]).ageRange?.value).toEqual([25, 30]);
    expect(extractSlopProfile([base + "at least five years older than me" + tail]).ageRange?.value).toEqual([35, 99]);
    expect(extractSlopProfile([base + "not at least 5 years older than me" + tail]).ageRange?.value).toEqual([18, 34]);
  });

  it("reads floor, limit, copula and cutoff vocabulary as the bounds they state", () => {
    expect(extractSlopProfile(["looking for men lower limit 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men lower age limit 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men age floor 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men minimum is 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men maximum is 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men cap is 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men ceiling at 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men cutoff at 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men 40 is the max"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men 25 is the minimum"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men lower limit 25 and maximum is 40"]).ageRange?.value).toEqual([25, 40]);
  });

  it("reads fewer, starting-from, until and post-number direction forms", () => {
    expect(extractSlopProfile(["looking for men no fewer than 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men fewer than 40"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men 40 or fewer"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men starting from 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men beginning at 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men from age 25"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men up until 40"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men 25 until 40"]).ageRange?.value).toEqual([25, 40]);
    expect(extractSlopProfile(["looking for men 25 upward"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men 40 downwards"]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile(["looking for men 25 & up"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men ages 25 up"]).ageRange?.value).toEqual([25, 99]);
    expect(extractSlopProfile(["looking for men 25 min"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men from 25"]).ageRange?.value).toBeUndefined();
  });

  it("widens decades on a post-number tail and reads something decades", () => {
    expect(extractSlopProfile(["looking for men in their 30s or older"]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile(["looking for men in their 20s or younger"]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile(["looking for men late 20s or older"]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile(["looking for men 30s and up"]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile(["looking for men 30s or younger"]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile(["looking for men 30s or older than 40"]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile(["looking for men 30-something"]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile(["looking for men thirty-something"]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile(["looking for men 30-something or older"]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile(["looking for men no one in their 30s"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["looking for men nobody in their 30s"]).ageRange?.value).toBeUndefined();
  });

  it("reads around fillers, spelled relative numbers and bare my-age forms", () => {
    expect(extractSlopProfile(["looking for men around the age of 30"]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile(["looking for men around thirty"]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile(["looking for men 30-ish"]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "within five years of my age" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "give or take 5 years" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "5 years either side" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "around my age give or take 5 years" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "within a few years of my age" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "someone my age" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "same age as me" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "not within 5 years of my age" + tail]).ageRange?.value).toBeUndefined();
  });

  it("reads no range from a mere age mention or a long subject negation", () => {
    expect(extractSlopProfile(["I'm 30, my sister is my age"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 30 and I have lived here give or take 5 years"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 30, people my age are annoying"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 30, my coworker is the same age as me"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 30, my coworkers are around my age"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["I'm 30, my friends are my age or so"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one should ever be within 5 years of my age" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody is allowed to be within 5 years of my age" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody should ever be my age" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "no one should ever be within a few years of my age" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be at most 5 years older than me" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody is allowed to be older than me" + tail]).ageRange?.value).toBeUndefined();
  });
});
