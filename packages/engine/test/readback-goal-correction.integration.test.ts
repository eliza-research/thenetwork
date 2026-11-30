import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";
import { applyCorrection, readBack } from "../src/packs/dating/onboard.ts";

// spec/slopOnboarding.md, "A correction needs another confirmation"; "Only a plain yes confirms the read-back"
describe("dating onboarding read-back goal correction", () => {
  const profile = () => extractSlopProfile([
    "I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles, something casual.",
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile();
    expect(readBack(p)).toContain("something casual");
    const answered = applyCorrection(p, "yes");
    expect(answered.goal?.value).toBe("casual");
    expect(answered.confirmed).toBe(true);
  });

  it("does not confirm when the answer changes the goal to long-term", () => {
    const p = profile();
    expect(p.goal?.value).toBe("casual");
    expect(readBack(p)).toContain("something casual");
    const answered = applyCorrection(p, "yes, something long-term");
    expect(answered.goal?.value).toBe("long_term");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("does not confirm when the answer changes the goal to unsure", () => {
    const answered = applyCorrection(profile(), "yes, see where it goes");
    expect(answered.goal?.value).toBe("unsure");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("keeps the goal when an unsure phrase answers another question", () => {
    const p = profile();
    expect(extractSlopProfile([{ text: "yes, open to either", asked: "seeks" }], p).goal?.value).toBe("casual");
    expect(extractSlopProfile([{ text: "yes, open to anything", asked: "distance" }], p).goal?.value).toBe("casual");
    expect(extractSlopProfile([{ text: "yes, either way", asked: "ageRange" }], p).goal?.value).toBe("casual");
    expect(extractSlopProfile([{ text: "yes, open to anything", asked: "interests" }], p).goal?.value).toBe("casual");
  });

  it("keeps the goal when an unsure phrase names another field", () => {
    expect(applyCorrection(profile(), "yes, open to anything on distance").goal?.value).toBe("casual");
  });

  it("keeps the goal on an incidental long-term mention", () => {
    expect(applyCorrection(profile(), "yes, long-term lease though").goal?.value).toBe("casual");
  });
});
