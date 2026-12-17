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

describe("dating onboarding ish age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads an ish span endpoint at the bound its ish age states", () => {
    expect(extractSlopProfile([base + "30ish to 40" + tail]).ageRange?.value).toEqual([27, 40]);
    expect(extractSlopProfile([base + "30 to 40ish" + tail]).ageRange?.value).toEqual([30, 43]);
    expect(extractSlopProfile([base + "30-40ish" + tail]).ageRange?.value).toEqual([30, 43]);
    expect(extractSlopProfile([base + "30ish-40ish" + tail]).ageRange?.value).toEqual([27, 43]);
    expect(extractSlopProfile([base + "25 to 30ish" + tail]).ageRange?.value).toEqual([25, 33]);
    expect(extractSlopProfile([base + "95ish to 99ish" + tail]).ageRange?.value).toEqual([92, 99]);
    expect(extractSlopProfile([base + "90 to 99ish" + tail]).ageRange?.value).toEqual([90, 99]);
    expect(extractSlopProfile([base + "80s to 99ish" + tail]).ageRange?.value).toEqual([80, 99]);
    expect(extractSlopProfile([base + "30 or so to 40" + tail]).ageRange?.value).toEqual([27, 40]);
    expect(extractSlopProfile([base + "30 to 40 or so" + tail]).ageRange?.value).toEqual([30, 43]);
    expect(extractSlopProfile([base + "between 30ish and 40" + tail]).ageRange?.value).toEqual([27, 40]);
    expect(extractSlopProfile([{ text: "30ish to 40", asked: "ageRange" }]).ageRange?.value).toEqual([27, 40]);
  });

  it("reads an ish endpoint beside a decade leg", () => {
    expect(extractSlopProfile([base + "30s to 40ish" + tail]).ageRange?.value).toEqual([30, 43]);
    expect(extractSlopProfile([base + "30ish to 40s" + tail]).ageRange?.value).toEqual([27, 49]);
    expect(extractSlopProfile([base + "late 20s to 35ish" + tail]).ageRange?.value).toEqual([26, 38]);
    expect(extractSlopProfile([base + "35ish to late 40s" + tail]).ageRange?.value).toEqual([32, 49]);
  });

  it("reads a spelled ish age like its digits", () => {
    expect(extractSlopProfile([base + "thirtyish" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "thirty-ish" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "thirty or so" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "twenty-fiveish" + tail]).ageRange?.value).toEqual([22, 28]);
    expect(extractSlopProfile([base + "fortyish" + tail]).ageRange?.value).toEqual([37, 43]);
    expect(extractSlopProfile([{ text: "thirtyish", asked: "ageRange" }]).ageRange?.value).toEqual([27, 33]);
  });

  it("keeps plain spans, unit tails, self and negated ish phrases, and mention order reading as before", () => {
    expect(extractSlopProfile([base + "30ish" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "30 to 40" + tail]).ageRange?.value).toEqual([30, 40]);
    expect(extractSlopProfile([base + "30ish to 40 miles" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "30 to 40ish miles" + tail]).ageRange?.value).toEqual([30, 40]);
    expect(extractSlopProfile([base + "i'm thirtyish" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile(["not thirtyish, looking for men"]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "30ish to 40, actually 25 to 35" + tail]).ageRange?.value).toEqual([25, 35]);
    expect(extractSlopProfile([base + "25 to 35, 30ish to 40" + tail]).ageRange?.value).toEqual([27, 40]);
  });
});
