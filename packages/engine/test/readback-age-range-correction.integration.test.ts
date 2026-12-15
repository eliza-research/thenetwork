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

describe("dating onboarding numeric onwards/even bounds and verb-excluded numeric pairs and bounds", () => {
  const P = (x: string) => extractSlopProfile([`I'm a woman, 30, zip 11211, looking for men ${x}, within 10 miles, something casual.`]).ageRange?.value;

  it("widens a wanted numeric bound or pair on its onwards/even tail", () => {
    expect(P("40 onwards")).toEqual([40, 99]);
    expect(P("40 onward")).toEqual([40, 99]);
    expect(P("40 or even older")).toEqual([40, 99]);
    expect(P("40 and even older")).toEqual([40, 99]);
    expect(P("30 or even younger")).toEqual([18, 30]);
    expect(P("25 to 30 onwards")).toEqual([25, 99]);
    expect(P("25 to 30 and onwards")).toEqual([25, 99]);
    expect(P("25 to 30 or even older")).toEqual([25, 99]);
    expect(P("25 to 30 or even younger")).toEqual([18, 30]);
    expect(extractSlopProfile([{ text: "40 onwards", asked: "ageRange" }]).ageRange?.value).toEqual([40, 99]);
  });

  it("flips a numeric pair excluded through a dating verb or no-group frame", () => {
    expect(P("don't want anyone 25 to 30 or older")).toEqual([18, 24]);
    expect(P("don't want anyone 25 to 30 or younger")).toEqual([31, 99]);
    expect(P("don't want anyone 25 to 30 onwards")).toEqual([18, 24]);
    expect(P("don't want anyone 25 to 30 or even older")).toEqual([18, 24]);
    expect(P("no guys 25 to 30 or older")).toEqual([18, 24]);
    expect(P("never date anyone 25 to 30 or older")).toEqual([18, 24]);
    expect(P("don't want anyone aged 25 to 30 or older")).toEqual([18, 24]);
    expect(P("don't want anyone 25 to 30")).toBeUndefined();
    expect(P("don't want anyone 18 to 30 or older")).toBeUndefined();
  });

  it("flips a numeric bound excluded through a dating verb or no-group frame", () => {
    expect(P("don't want anyone over 40")).toEqual([18, 40]);
    expect(P("no men over 40")).toEqual([18, 40]);
    expect(P("no women under 25")).toEqual([25, 99]);
    expect(P("don't want anyone under 25")).toEqual([25, 99]);
    expect(P("don't want anyone 40 or older")).toEqual([18, 39]);
    expect(P("don't want anyone 40 onwards")).toEqual([18, 39]);
    expect(P("don't want anyone 40 and up")).toEqual([18, 39]);
    expect(P("don't want anyone 30 or younger")).toEqual([31, 99]);
    expect(P("no guys at least 40")).toEqual([18, 39]);
    expect(P("don't want anyone at most 30")).toEqual([31, 99]);
    expect(P("no men 40+")).toEqual([18, 39]);
  });

  it("flips subject/modal numeric tails the modal post-number flips do not reach, and composes with stated bounds", () => {
    expect(P("must not ever be 25 to 30 onwards")).toEqual([18, 24]);
    expect(P("nobody 25 to 30 or even younger")).toEqual([31, 99]);
    expect(P("must not ever be 40 onwards")).toEqual([18, 39]);
    expect(P("must not ever be 40 or even older")).toEqual([18, 39]);
    expect(P("must not ever be 40 or older")).toEqual([18, 39]);
    expect(P("must not ever be 30 or even younger")).toEqual([31, 99]);
    expect(P("nobody 40 or older")).toEqual([18, 39]);
    expect(P("don't want anyone 25 to 30 or older but at least 20")).toEqual([20, 24]);
    expect(P("20 to 40, don't want anyone 25 to 30 or older")).toEqual([20, 24]);
    expect(P("don't want anyone over 40 but at least 25")).toEqual([25, 40]);
    expect(P("20 to 50, no men over 40")).toEqual([20, 40]);
  });

  it("keeps plain pairs, waived forms, relative tails, and units unchanged", () => {
    expect(P("25 to 30")).toEqual([25, 30]);
    expect(P("40 or older")).toEqual([40, 99]);
    expect(P("over 40")).toEqual([41, 99]);
    expect(P("no, 25 to 30")).toEqual([25, 30]);
    expect(P("don't want kids, men 25 to 30")).toEqual([25, 30]);
    expect(P("nobody has to be 40 onwards")).toBeUndefined();
    expect(P("don't have to date anyone 40 onwards")).toBeUndefined();
    expect(P("40 or even older than me")).toBeUndefined();
    expect(P("don't want anyone 40 or even older than me")).toBeUndefined();
    expect(P("don't want anyone 25 to 30 or older than me")).toEqual([25, 30]);
    expect(P("40 onwards miles")).toBeUndefined();
  });
});
