import { describe, expect, it } from "vitest";
import { extractLoveProfile } from "../src/packs/love/extract.ts";

describe("dating type wants/self in one sentence", () => {
  it("keeps wants and self traits apart when both cues share a sentence", () => {
    const p = extractLoveProfile([
      "My type is adventurous people, friends would describe me as artsy.",
    ]);
    expect(p.typeWants?.value).toEqual([1, 0, 0, 0, 0]);
    expect(p.typeSelf?.value).toEqual([0, 0, 1, 0, 0]);
  });

  it("keeps them apart in the reverse order too", () => {
    const p = extractLoveProfile([
      "Friends describe me as artsy and my type is adventurous.",
    ]);
    expect(p.typeWants?.value).toEqual([1, 0, 0, 0, 0]);
    expect(p.typeSelf?.value).toEqual([0, 0, 1, 0, 0]);
  });

  it("still reads a trait list that continues past a comma", () => {
    const p = extractLoveProfile(["I click with adventurous, artsy people."]);
    expect(p.typeWants?.value).toEqual([1, 0, 1, 0, 0]);
    expect(p.typeSelf).toBeUndefined();
  });
});

describe("traits stated before their cue", () => {
  it("attributes a fronted trait list to the cue that follows", () => {
    const p = extractLoveProfile(["Artsy and creative, that's how friends describe me"]);
    expect(p.typeSelf).toBeDefined();
    expect(p.typeSelf!.value.some(v => v === 1)).toBe(true);
    const w = extractLoveProfile(["Adventurous and artsy is the kind of person i click with"]);
    expect(w.typeWants).toBeDefined();
    expect(w.typeWants!.value.some(v => v === 1)).toBe(true);
  });
});

describe("negation carries into inherited trait clauses", () => {
  it("does not count traits listed under a negated wants cue", () => {
    const p = extractLoveProfile(["I don't click with adventurous, artsy people."]);
    expect(p.typeWants).toBeUndefined();
  });

  it("does not count traits listed under a negated self cue", () => {
    const p = extractLoveProfile(["Friends would not describe me as artsy, creative."]);
    expect(p.typeSelf).toBeUndefined();
  });
});
