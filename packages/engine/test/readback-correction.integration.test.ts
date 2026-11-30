import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";
import { applyCorrection, readBack } from "../src/packs/dating/onboard.ts";

describe("dating onboarding read-back correction", () => {
  const profile = (trans: string) => extractSlopProfile([
    `I'm a woman, 30, zip 11211, looking for men 25-35, within 10 miles.${trans ? ` ${trans}` : ""}`,
  ]);

  it("confirms an unchanged profile on a plain yes", () => {
    const p = profile("I'm open to trans people.");
    expect(readBack(p)).toBeDefined();
    const answered = applyCorrection(p, "yes");
    expect(answered.transOpenness?.value).toBe("open");
    expect(answered.confirmed).toBe(true);
  });

  it("confirms an unchanged profile when the answer repeats the same trans-openness", () => {
    const p = profile("I'm open to trans people.");
    expect(p.transOpenness?.value).toBe("open");
    expect(readBack(p)).toBeDefined();
    const answered = applyCorrection(p, "yes, open to trans people");
    expect(answered.transOpenness?.value).toBe("open");
    expect(answered.confirmed).toBe(true);
  });

  it("does not confirm when the answer changes trans-openness from not_open to open", () => {
    const p = profile("Cis only.");
    expect(p.transOpenness?.value).toBe("not_open");
    expect(readBack(p)).toBeDefined();
    const answered = applyCorrection(p, "yes, open to trans people");
    expect(answered.transOpenness?.value).toBe("open");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("does not confirm when the answer sets trans-openness from undefined to open", () => {
    const p = profile("");
    expect(p.transOpenness).toBeUndefined();
    expect(readBack(p)).toBeDefined();
    const answered = applyCorrection(p, "yes, open to trans people");
    expect(answered.transOpenness?.value).toBe("open");
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });

  it("does not confirm when the answer changes shownTo", () => {
    const p = extractSlopProfile([
      { text: "I'm nonbinary, 30, zip 11211, looking for women and men 25-35, within 10 miles. Open to trans people." },
      { text: "men", asked: "shownTo" },
    ]);
    expect(p.shownTo?.value).toEqual(["man"]);
    expect(readBack(p)).toBeDefined();
    const answered = applyCorrection(p, "yes, women", { asked: "shownTo" });
    expect(answered.shownTo?.value).toEqual(["woman"]);
    expect(answered.confirmed).toBe(false);
    expect(answered.matchable).toBe(false);
  });
});
