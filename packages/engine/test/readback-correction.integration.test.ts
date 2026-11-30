import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";
import { applyCorrection, readBack } from "../src/packs/dating/onboard.ts";

// spec/slopOnboarding.md, "A correction needs another confirmation"; "Only a plain yes confirms the read-back"
describe("dating onboarding read-back correction", () => {
  const profile = (trans: string) => extractSlopProfile([
    `I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles. ${trans}`,
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile("I'm open to trans people.");
    expect(readBack(p)).toBeDefined();
    const answered = applyCorrection(p, "yes");
    expect(answered.transOpenness?.value).toBe("open");
    expect(answered.confirmed).toBe(true);
  });

  it("does not confirm when the answer changes the trans-openness field", () => {
    const p = profile("Cis only.");
    expect(p.transOpenness?.value).toBe("not_open");
    expect(readBack(p)).toBeDefined();
    const answered = applyCorrection(p, "yes, open to trans people");
    expect(answered.transOpenness?.value).toBe("open");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });
});
