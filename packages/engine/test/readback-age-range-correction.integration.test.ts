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

describe("dating onboarding decade attainment age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"has passed their 30s\" as the ages above the decade, not the decade itself", () => {
    expect(extractSlopProfile([base + "has passed their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "passed their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has already passed their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has passed his 40s" + tail]).ageRange?.value).toEqual([50, 99]);
    expect(extractSlopProfile([base + "has passed their thirties" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has left their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has finished their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([{ text: "has passed their 30s", asked: "ageRange" }]).ageRange?.value).toEqual([40, 99]);
  });

  it("reads qualified and pair completion above the span's last age", () => {
    expect(extractSlopProfile([base + "has passed their late 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has passed their early 30s" + tail]).ageRange?.value).toEqual([34, 99]);
    expect(extractSlopProfile([base + "has passed their early to mid 30s" + tail]).ageRange?.value).toEqual([37, 99]);
  });

  it("reads \"has entered their 30s\" as the ages from the decade up", () => {
    expect(extractSlopProfile([base + "has entered their 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has hit their 30s" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has reached their 40s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "entered their late 30s" + tail]).ageRange?.value).toEqual([36, 99]);
  });

  it("reads negated completion as the ages through the span's last age", () => {
    expect(extractSlopProfile([base + "hasn't passed their 30s yet" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "not yet passed their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "has yet to pass their 30s" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "hasn't passed their 40s yet" + tail]).ageRange?.value).toEqual([18, 49]);
  });

  it("reads negated numeric and birthday attainment as caps", () => {
    expect(extractSlopProfile([base + "hasn't passed 30 yet" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "has not passed 40 yet" + tail]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile([base + "not past their 30th birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "never past his 40th birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "over 25, hasn't passed 30 yet" + tail]).ageRange?.value).toEqual([26, 30]);
  });

  it("keeps stated bounds and the stricter attainment alongside the attainment range", () => {
    expect(extractSlopProfile([base + "has passed their 30s, under 50" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "under 50, has passed their 30s" + tail]).ageRange?.value).toEqual([40, 49]);
    expect(extractSlopProfile([base + "over 25, has passed their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has passed their 30s, has passed their 40s" + tail]).ageRange?.value).toEqual([50, 99]);
    expect(extractSlopProfile([base + "hasn't passed their 30s yet, over 25" + tail]).ageRange?.value).toEqual([26, 39]);
  });

  it("keeps self, third-party, excluded, future, and unit attainment phrases reading as before", () => {
    expect(extractSlopProfile([base + "i have passed my 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister has passed her 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my sister has passed her 30s" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "my coworker has passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my neighbor has entered their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my neighbour has passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my colleague has passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my boss has entered their 40s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "a coworker has passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my dentist has passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my older sister has passed her 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my coworker has passed their 30s" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "my coworker hasn't passed 30 yet" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone who has passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody who has passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will have passed their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has passed their 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([{ text: "hasn't passed 30 yet", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("keeps wanted who-subjects reading as attainment", () => {
    expect(extractSlopProfile([base + "someone who has passed their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "someone my age who has passed their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "in my area who have passed their 30s" + tail]).ageRange?.value).toEqual([40, 99]);
  });

  it("keeps existing readings", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't hit their 30s yet" + tail]).ageRange?.value).toEqual([30, 39]);
  });
});
