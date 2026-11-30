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
});
