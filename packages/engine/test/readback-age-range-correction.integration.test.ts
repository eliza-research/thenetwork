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

describe("dating onboarding spelled age ranges", () => {
  const base = "I'm a woman, 30, zip 11211, looking for men ";
  const tail = ", within 10 miles, something casual.";

  it("reads spelled approach, almost, and shy-of caps as the ages below the number", () => {
    expect(extractSlopProfile([base + "pushing thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "approaching forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "nearing twenty-five" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "closing in on thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the cusp of thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the verge of forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "pushing thirty-five" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "pushing thirty years old" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "pushing their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "approaching his fortieth birthday" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "almost thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "nearly forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "almost thirty-five" + tail]).ageRange?.value).toEqual([18, 34]);
    expect(extractSlopProfile([base + "almost their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "shy of thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "just shy of forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "a few months shy of thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "shy of twenty-five" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "shy of their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "shy of their twenty-first birthday" + tail]).ageRange?.value).toEqual([18, 20]);
    expect(extractSlopProfile([{ text: "pushing thirty", asked: "ageRange" }]).ageRange?.value).toEqual([18, 29]);
  });

  it("reads spelled attainment as the ages from the number up", () => {
    expect(extractSlopProfile([base + "has turned thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "just turned thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "turned thirty last week" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "already turned forty" + tail]).ageRange?.value).toEqual([40, 99]);
    expect(extractSlopProfile([base + "has turned eighteen" + tail]).ageRange?.value).toEqual([18, 99]);
    expect(extractSlopProfile([base + "has had their thirtieth birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has had their twenty-first birthday" + tail]).ageRange?.value).toEqual([21, 99]);
    expect(extractSlopProfile([base + "has passed their thirtieth birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "past their thirtieth birthday" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "has passed thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([{ text: "has turned thirty", asked: "ageRange" }]).ageRange?.value).toEqual([30, 99]);
  });

  it("reads not-yet attainment as the ages below the boundary, and negated passing at the number", () => {
    expect(extractSlopProfile([base + "not yet thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to be thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "still not thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't turned thirty yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't turned thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet turned thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to turn thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't had their thirtieth birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet had their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "hasn't passed their thirtieth birthday yet" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet passed their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "yet to pass their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not past their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "not yet passed 30" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "yet to pass 30" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "has yet to pass 40" + tail]).ageRange?.value).toEqual([18, 40]);
    expect(extractSlopProfile([base + "not passed 30 yet" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "not yet passed thirty" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "yet to pass thirty" + tail]).ageRange?.value).toEqual([18, 30]);
  });

  it("reads plain spelled bounds, before caps, and side-of bounds", () => {
    expect(extractSlopProfile([base + "over thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "under thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "at least thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "older than thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "younger than thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "no older than thirty" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "up to thirty" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "thirty and up" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "thirty-plus" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "thirty max" + tail]).ageRange?.value).toEqual([18, 30]);
    expect(extractSlopProfile([base + "over twenty-five" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "under forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "before turning thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "before their thirtieth birthday" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "right side of thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "on the right side of forty" + tail]).ageRange?.value).toEqual([18, 39]);
    expect(extractSlopProfile([base + "wrong side of thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "on the wrong side of forty" + tail]).ageRange?.value).toEqual([41, 99]);
  });

  it("reads spelled approximations and creeping-up-on caps", () => {
    expect(extractSlopProfile([base + "around thirty" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "about forty" + tail]).ageRange?.value).toEqual([37, 43]);
    expect(extractSlopProfile([base + "close to thirty" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "creeping up on 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "creeping up on thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "creeping up on their 30s" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "creeping up on their thirties" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "creeping up on their late 20s" + tail]).ageRange?.value).toEqual([18, 25]);
  });

  it("keeps a stated bound and the stricter bound alongside a spelled bound", () => {
    expect(extractSlopProfile([base + "over 25, pushing thirty" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "pushing thirty, at least 25" + tail]).ageRange?.value).toEqual([25, 29]);
    expect(extractSlopProfile([base + "under 35, almost thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has turned thirty, under 40" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "over thirty, under forty" + tail]).ageRange?.value).toEqual([31, 39]);
    expect(extractSlopProfile([base + "over 25, not yet passed 30" + tail]).ageRange?.value).toEqual([26, 30]);
    expect(extractSlopProfile([base + "over 25, creeping up on their 30s" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "creeping up on their 30s, over 25" + tail]).ageRange?.value).toEqual([26, 29]);
    expect(extractSlopProfile([base + "pushing forty, pushing thirty" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "has turned twenty-five, has turned thirty" + tail]).ageRange?.value).toEqual([30, 99]);
    expect(extractSlopProfile([base + "under 25, under thirty" + tail]).ageRange?.value).toEqual([18, 24]);
    expect(extractSlopProfile([base + "under thirty, under 25" + tail]).ageRange?.value).toEqual([18, 24]);
  });

  it("keeps self, excluded, future, party, and unit spelled phrases reading as before", () => {
    expect(extractSlopProfile([base + "i'm pushing thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm almost thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i turned thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i have had a thirtieth birthday" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone pushing thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "nobody almost thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "don't want anyone creeping up on their 30s" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will have turned thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "pushing thirty miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "pushing their thirtieth birthday party" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "has turned thirty degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over thirty miles" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my brother is over thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "my sister is under forty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "i'm over thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over thirty degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "under forty degrees" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, over thirty" + tail]).ageRange?.value).toEqual([31, 99]);
    expect(extractSlopProfile([base + "before thirty days" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "must not be before thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "doesn't have to be pushing thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "pushing eighteen" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "over 25, my brother is pushing thirty" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "over 25, my brother has turned thirty" + tail]).ageRange?.value).toEqual([26, 99]);
    expect(extractSlopProfile([base + "pushing 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "creeping up on their 30s miles" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([{ text: "pushing thirty", asked: "distance" }]).ageRange?.value).toBeUndefined();
  });

  it("keeps existing readings", () => {
    expect(extractSlopProfile([base + "in their 30s" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "in her thirties" + tail]).ageRange?.value).toEqual([30, 39]);
    expect(extractSlopProfile([base + "under 30" + tail]).ageRange?.value).toEqual([18, 29]);
    expect(extractSlopProfile([base + "close to 30" + tail]).ageRange?.value).toEqual([27, 33]);
    expect(extractSlopProfile([base + "thirty years old" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "turning thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "turning 30" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "will turn thirty" + tail]).ageRange?.value).toBeUndefined();
    expect(extractSlopProfile([base + "about to turn thirty" + tail]).ageRange?.value).toBeUndefined();
  });
});
