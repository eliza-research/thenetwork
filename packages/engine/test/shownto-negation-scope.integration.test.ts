import { describe, expect, it } from "vitest";
import { emptyOnboarding, extractSlopProfile } from "../src/packs/dating/extract.ts";

describe("dating shownTo answer reading", () => {
  const shownTo = (text: string) => {
    const seed = extractSlopProfile([{ text: "I'm nonbinary", asked: "gender" }], emptyOnboarding(), { market: "nyc" });
    return extractSlopProfile([{ text, asked: "shownTo" }], seed, { market: "nyc" }).shownTo?.value;
  };

  it("keeps the affirmed side when the other side is negated in the same clause", () => {
    expect(shownTo("women and not men")).toEqual(["woman"]);
    expect(shownTo("men and not women")).toEqual(["man"]);
    expect(shownTo("women not men")).toEqual(["woman"]);
  });

  it("still reads a negation that covers both sides as neither", () => {
    expect(shownTo("not women or men")).toEqual([]);
    expect(shownTo("neither women nor men")).toEqual([]);
    expect(shownTo("neither")).toEqual([]);
  });

  it("keeps a postposed no on the side it follows", () => {
    expect(shownTo("men are a no for me, women and nonbinary folks yes")).toEqual(["woman"]);
  });

  it("keeps the comma and but forms unchanged", () => {
    expect(shownTo("women, not men")).toEqual(["woman"]);
    expect(shownTo("not men, just women")).toEqual(["woman"]);
    expect(shownTo("men but not women")).toEqual(["man"]);
    expect(shownTo("both")).toEqual(["man", "woman"]);
    expect(shownTo("women only")).toEqual(["woman"]);
  });

  it("does not let a verb-phrase negation leak across 'and' to the affirmed side", () => {
    expect(shownTo("I don't want to be shown to men and women")).toEqual([]);
    expect(shownTo("don't show me to men and women")).toEqual([]);
    expect(shownTo("not to men and women")).toEqual([]);
    expect(shownTo("never show me to men and women")).toEqual([]);
  });

  it("does not let a leading negation leak across 'and' to the affirmed side", () => {
    expect(shownTo("not women and men")).toEqual(["man"]);
    expect(shownTo("no men and women")).toEqual(["woman"]);
    expect(shownTo("not men and women")).toEqual(["woman"]);
    expect(shownTo("not women and not men")).toEqual([]);
    expect(shownTo("not women and men and not nonbinary")).toEqual(["man"]);
  });

  it("keeps a both-sides marker across a clause break or trailing fillers", () => {
    expect(shownTo("not men and women, either")).toEqual([]);
    expect(shownTo("not men and women, not at all")).toEqual([]);
    expect(shownTo("no men and women at all please")).toEqual([]);
    expect(shownTo("not men and women either lol")).toEqual([]);
    // The marker must not leak from a real next clause.
    expect(shownTo("not men and women are fine, I'm not picky at all")).toEqual(["woman"]);
    expect(shownTo("not men, and women are totally fine, no problem at all")).toEqual(["woman"]);
  });

  it("keeps a both-sides marker before any short sign-off after it", () => {
    expect(shownTo("not men and women either tbh")).toEqual([]);
    expect(shownTo("not men and women at all honestly")).toEqual([]);
    expect(shownTo("no men and women at all thank you")).toEqual([]);
    expect(shownTo("not men and women, not either")).toEqual([]);
    expect(shownTo("not men and women, either really")).toEqual([]);
    // A tail after the marker never reopens the list: the member rejected
    // women, so women stay dropped even when the tail names men (as on
    // develop, men stay dropped too).
    expect(shownTo("not men and women either or men")).toEqual([]);
    expect(shownTo("not men and women either please show me to men")).toEqual([]);
  });

  it("does not let a sign-off after a both-sides marker leak the second gender", () => {
    expect(shownTo("not men and women either no offense")).toEqual([]);
    expect(shownTo("not men and women at all no thanks")).toEqual([]);
    expect(shownTo("not men and women either dont judge me")).toEqual([]);
    expect(shownTo("not men and women, not at all no offense")).toEqual([]);
    expect(shownTo("not men and women, either no offense")).toEqual([]);
  });

  it("does not let a both-sides marker leak across 'and' to the affirmed side", () => {
    expect(shownTo("neither men and women")).toEqual([]);
    expect(shownTo("no men and women at all")).toEqual([]);
    expect(shownTo("not men and women either")).toEqual([]);
    expect(shownTo("not women and men either")).toEqual([]);
  });
});
