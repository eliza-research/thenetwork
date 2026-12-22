import { describe, expect, it } from "vitest";
import { extractLoveProfile, loveOnboardTags } from "../src/packs/love/extract.ts";

describe("dating type answer", () => {
  it("stores a stated type and self-description as wants/self tags", () => {
    const p = extractLoveProfile([
      "I click with adventurous, artsy people. My friends would describe me as intellectual and a homebody.",
    ]);
    expect(p.typeWants?.value).toEqual([1, 0, 1, 0, 0]);
    expect(p.typeSelf?.value).toEqual([0, 1, 0, 0, 1]);
    const tags = loveOnboardTags(p).tags.map(t => t.tag);
    expect(tags).toContain("love:wants:adventurous=1");
    expect(tags).toContain("love:self:homebody=1");
    expect(tags.filter(t => t.startsWith("love:wants:"))).toHaveLength(5);
    expect(tags.filter(t => t.startsWith("love:self:"))).toHaveLength(5);
  });

  it("stores a type stated with my-type and friends-say wording", () => {
    const p = extractLoveProfile(["My type is ambitious and creative. Friends say I'm pretty adventurous."]);
    expect(p.typeWants?.value).toEqual([0, 0, 1, 1, 0]);
    expect(p.typeSelf?.value).toEqual([1, 0, 0, 0, 0]);
  });

  it("does not store quoted, third-party, hypothetical, or negated type talk", () => {
    for (const text of [
      "She said her type is adventurous people.",
      'She said "my type is adventurous".',
      "She said 'my type is adventurous'.",
      "My friend says my type is adventurous.",
      'My friend told me "friends describe me as artsy".',
      "My friend's type is ambitious guys.",
      "What if my type is adventurous?",
      "My type is not adventurous at all.",
      "I am adventurous and artsy.",
      "My type is tall people with dogs.",
    ]) {
      const p = extractLoveProfile([text]);
      expect(p.typeWants, text).toBeUndefined();
      expect(p.typeSelf, text).toBeUndefined();
    }
  });
});
