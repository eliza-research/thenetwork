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

describe("dating onboarding spelled ordinal birthday age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads \"knocking on their twenty-first birthday\" and its approach siblings as the ages below the birthday's number", () => {
    expect(extractSlopProfile([base + "knocking on their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "knocking on their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "knocking on the door of her forty-second birthday" + tail]).ageRange?.value).toEqual([18, 41]);
    expect(extractSlopProfile([base + "coming up on their twenty-fifth birthday" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "on the brink of their thirty-first birthday" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "on the threshold of his fiftieth birthday" + tail]).ageRange?.value).toEqual([18, 49]);
    expect(extractSlopProfile([base + "headed for their twenty-third birthday" + tail]).ageRange?.value).toEqual([18, 22]);
    expect(extractSlopProfile([base + "going on their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "knocking on their nineteenth birthday" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([base + "staring down their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "staring down their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads compound ordinal birthdays in the before-reaching and away-from frames as the ages below the birthday's number", () => {
    expect(extractSlopProfile([base + "before reaching their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "before hitting their thirty-second birthday" + tail]).ageRange?.value).toEqual([18, 31]);
    expect(extractSlopProfile([base + "before they reach their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "before reaching their nineteenth birthday" + tail]).ageRange?.value).toEqual([18, 18]);
    expect(extractSlopProfile([base + "weeks away from their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "a few months away from her twenty-sixth birthday" + tail]).ageRange?.value).toEqual([18, 25]);
  });

  it("merges a spelled ordinal birthday cap with a stated bound instead of widening past it", () => {
    expect(extractSlopProfile([base + "over 25, knocking on their thirty-first birthday" + tail]).ageRange?.value).toEqual([26, 30]);
    expect(extractSlopProfile([base + "over 25, before reaching their thirty-second birthday" + tail]).ageRange?.value).toEqual([26, 31]);
    expect(extractSlopProfile([base + "under 50, staring down their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([base + "someone my age who is knocking on their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
  });

  it("keeps self, third-party, excluded, future, party, and unit spelled ordinal birthday phrases reading as before", () => {
    expect(extractSlopProfile([base + "i'm knocking on their twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister is knocking on her twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my coworker is staring down their twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will be knocking on their twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone knocking on their twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be before reaching their twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "knocking on their twenty-first birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "before reaching their twenty-first birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "knocking on my twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "knocking on their eighteenth birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm 29, knocking on their twenty-first birthday" + tail]).ageRange?.value).toBeUndefined();
  });
});
