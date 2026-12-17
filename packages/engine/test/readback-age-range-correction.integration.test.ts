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

describe("dating onboarding approach, horizon, exit, seen, side, and mark age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"inching toward their 30s\" and \"their 30s on the horizon\" as the ages below the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "inching toward their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "sneaking up on their 40s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "on the edge of their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "kissing their late 30s" + tail]).ageRange?.value).toEqual([18, 35]);
    expect(extractSlopProfile([base + "inching toward their early to mid 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "their 30s on the horizon" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "their 30s are looming" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "over 25, inching toward their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "their 30s on the horizon", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"inching toward 30\", \"30 on the horizon\", and \"not far off turning 30\" as the ages below the number", () => {
    expect(extractSlopProfile([base + "inching toward 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "edging towards forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "on the edge of their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "facing 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not far off turning 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "30 on the horizon" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "their 30th birthday is coming up" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "over 25, inching toward 30" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([{ text: "inching toward 30", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads \"no longer in their 20s\" and \"finished with their 20s\" as the ages above the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "no longer in their 20s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "finished with their early 20s" + tail]).ageRange?.value).toEqual([24, 99]);
    expect(extractSlopProfile([base + "has finished with their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "hasn't finished with their 20s yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "under 50, no longer in their 20s" + tail]).ageRange?.value).toEqual([30, 49]);
    expect(extractSlopProfile([{ text: "no longer in their 20s", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("reads \"hasn't seen 30 yet\", \"this side of 30\", and \"under the 30 mark\" as the bounds they state", () => {
    expect(extractSlopProfile([base + "hasn't seen 30 yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has seen 30" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "yet to see thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "this side of 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "older side of 30" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "under the 30 mark" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "over the 30 mark" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "approaching the thirty mark" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "over 25, hasn't seen 30 yet" + tail]).ageRange?.value).toEqual([26, 29]);
  });

  it("leaves self, third-party, waived, negated, excluded, and unit phrases unread", () => {
    expect(extractSlopProfile([base + "don't want anyone kissing 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is facing 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody has to be inching toward 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "inching toward 30 degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not far off 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not inching toward 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "not finished with their 20s" + tail]).ageRange?.value).toEqual([20, 29]);
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});
