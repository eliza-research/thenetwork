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

describe("dating onboarding knocking-on and directional age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads knocking-on approach phrases as the ages below the number", () => {
    expect(extractSlopProfile([base + "knocking on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "knocking on the door of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "coming up on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the brink of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the threshold of 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "headed for 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "heading towards 40" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "going on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "29 going on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "knocking on 35" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "knocking on 30 years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "who is knocking on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "knocking on their 30th birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "coming up on his 40th birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "knocking on 19" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([{ text: "knocking on 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads spelled knocking-on phrases as the ages below the number", () => {
    expect(extractSlopProfile([base + "knocking on thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "coming up on forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "on the brink of thirty-five" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "headed for thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "going on forty" + tail]).ageRange?.value).toEqual([18, 39]);
  });

  it("reads north, south, and bare past bounds as the bounds they state", () => {
    expect(extractSlopProfile([base + "north of 30" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "south of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "north of 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "south of 25" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "past 30" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "well past 30" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "beyond 40" + tail]).ageRange?.value).toEqual([41, 99]);
    expect(extractSlopProfile([base + "north of thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "south of forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "past thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([{ text: "north of 30", asked: "ageRange" }]).ageRange?.value).toEqual([31, 99]);
  });

  it("reads knocking-on and directional decades as the ages outside the decade", () => {
    expect(extractSlopProfile([base + "knocking on their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "coming up on their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the brink of their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "headed for their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "knocking on their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
    expect(extractSlopProfile([base + "knocking on early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "south of their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "north of their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "north of their early 30s" + tail]).ageRange?.value).toEqual([34, 99]);
    expect(extractSlopProfile([base + "knocking on their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("merges knocking-on and directional bounds with stated bounds in the same sentence", () => {
    expect(extractSlopProfile([base + "over 25, knocking on 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "under 40, north of 30" + tail]).ageRange?.value).toEqual([31, 39]);
    expect(extractSlopProfile([base + "over 25, south of 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "over 25, knocking on their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "north of 30, under 50" + tail]).ageRange?.value).toEqual([31, 49]);
    expect(extractSlopProfile([base + "past 30, under 50" + tail]).ageRange?.value).toEqual([31, 49]);
    expect(extractSlopProfile([base + "under 35, knocking on 30" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("leaves self, third-party, future, excluded, and non-age phrases unread", () => {
    expect(extractSlopProfile([base + "i'm knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will be knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "knocking on 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "north of 30 miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "south of 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "knocking on their 30th birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone north of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody north of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone past 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "half past 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "past 30 days" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone knocking on their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be north of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "knocking on 18" + tail]).ageRange?.value).toBeUndefined();
  });

  it("carries a self or third-party subject across a comma, but not a wanted frame", () => {
    expect(extractSlopProfile([base + "i'm 29, knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i am 29, knocking on thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother, knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is 29, knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister, north of 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will be 29, knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone, knocking on 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother, knocking on their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm 29, looking for men knocking on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "looking for men, knocking on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "my brother is 29, looking for women knocking on 30" + tail]).ageRange?.value).toEqual([18, 29]);
  });
});
