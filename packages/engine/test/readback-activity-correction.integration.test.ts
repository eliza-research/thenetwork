import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";
import { applyCorrection, readBack } from "../src/packs/dating/onboard.ts";

// spec/slopOnboarding.md, "A correction needs another confirmation"; "Only a plain yes confirms the read-back"
describe("dating onboarding read-back activity correction", () => {
  const profile = () => extractSlopProfile([
    "I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles. I'm open to trans people. Looking for something casual. I like drinks and books.",
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile();
    expect(readBack(p)).toContain("drinks");
    const answered = applyCorrection(p, "yes");
    expect(answered.activities.map(a => a.value)).toEqual(["drinks"]);
    expect(answered.confirmed).toBe(true);
    expect(answered.matchable).toBe(true);
  });

  it("does not confirm when the answer adds coffee as the first-date activity", () => {
    const p = profile();
    expect(p.activities.map(a => a.value)).toEqual(["drinks"]);
    expect(readBack(p)).toContain("drinks");
    const answered = applyCorrection(p, "yes, coffee");
    expect(answered.activities.map(a => a.value)).toContain("coffee");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("does not confirm when the answer adds a walk as the first-date activity", () => {
    const answered = applyCorrection(profile(), "yes, a walk");
    expect(answered.activities.map(a => a.value)).toContain("walk");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("reads an affirmed coffee correction with instead", () => {
    const answered = applyCorrection(profile(), "yes, coffee instead");
    expect(answered.activities.map(a => a.value)).toContain("coffee");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("keeps the activity when coffee names a time or another question", () => {
    const p = profile();
    expect(applyCorrection(p, "yes, coffee tomorrow").activities.map(a => a.value)).toEqual(["drinks"]);
    expect(applyCorrection(p, "yes, coffee tomorrow").confirmed).toBe(true);
    expect(extractSlopProfile([{ text: "yes, coffee", asked: "seeks" }], p).activities.map(a => a.value)).toEqual(["drinks"]);
    expect(extractSlopProfile([{ text: "yes, a walk", asked: "distance" }], p).activities.map(a => a.value)).toEqual(["drinks"]);
  });
});
