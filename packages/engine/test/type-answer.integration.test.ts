import { describe, expect, it } from "vitest";
import { extractSlopProfile, slopOnboardTags } from "../src/packs/dating/extract.ts";

describe("dating type answer", () => {
  it("stores a stated type and self-description as wants/self tags", () => {
    const p = extractSlopProfile([
      "I click with adventurous, artsy people. My friends would describe me as intellectual and a homebody.",
    ]);
    expect(p.typeWants?.value).toEqual([1, 0, 1, 0, 0]);
    expect(p.typeSelf?.value).toEqual([0, 1, 0, 0, 1]);
    const tags = slopOnboardTags(p).tags.map(t => t.tag);
    expect(tags).toContain("slop:wants:adventurous=1");
    expect(tags).toContain("slop:self:homebody=1");
    expect(tags.filter(t => t.startsWith("slop:wants:"))).toHaveLength(5);
    expect(tags.filter(t => t.startsWith("slop:self:"))).toHaveLength(5);
  });

  it("stores a type stated with my-type and friends-say wording", () => {
    const p = extractSlopProfile(["My type is ambitious and creative. Friends say I'm pretty adventurous."]);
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
      const p = extractSlopProfile([text]);
      expect(p.typeWants, text).toBeUndefined();
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("stores wants stated with want/prefer/drawn-to/go-for wording", () => {
    for (const [text, wants] of [
      ["I want someone adventurous and artsy.", [1, 0, 1, 0, 0]],
      ["I want someone who's adventurous.", [1, 0, 0, 0, 0]],
      ["I want an adventurous guy.", [1, 0, 0, 0, 0]],
      ["I want adventurous people.", [1, 0, 0, 0, 0]],
      ["I want adventurous guys.", [1, 0, 0, 0, 0]],
      ["I prefer adventurous people.", [1, 0, 0, 0, 0]],
      ["I'm drawn to adventurous people.", [1, 0, 0, 0, 0]],
      ["I go for adventurous types.", [1, 0, 0, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("stores multi-adjective wants with into/like wording", () => {
    for (const [text, wants] of [
      ["I'm into adventurous and artsy guys.", [1, 0, 1, 0, 0]],
      ["I like adventurous, artsy people.", [1, 0, 1, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("stores self-descriptions stated as what people say or friends call me", () => {
    for (const [text, self] of [
      ["People say I'm adventurous.", [1, 0, 0, 0, 0]],
      ["My friends call me adventurous.", [1, 0, 0, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants, text).toBeUndefined();
      expect(p.typeSelf?.value, text).toEqual(self);
    }
  });

  it("does not count a trait outside the cue's own object as a want", () => {
    for (const [text, wants] of [
      ["I go for anyone but homebody types", undefined],
      ["I'm a homebody and I go for adventurous types.", [1, 0, 0, 0, 0]],
      ["I'm adventurous and I prefer artsy people.", [0, 0, 1, 0, 0]],
      ["I'm adventurous, I want artsy guys.", [0, 0, 1, 0, 0]],
      ["I want adventurous people to travel with, I'm a homebody though.", [1, 0, 0, 0, 0]],
      ["I prefer homebody people over adventurous ones.", [0, 0, 0, 0, 1]],
      ["I want ambitious men, not homebody types.", [0, 0, 0, 1, 0]],
      ["I want someone who is not a homebody.", undefined],
      ["I prefer not to date smokers", undefined],
      ["I don't go for jocks", undefined],
      ["my friends go for artsy types but I don't", undefined],
      ["I want adventurous friends, not a date", undefined],
      ["I don't want artsy guys", undefined],
      ["I never go for artsy types", undefined],
      ["I'm not drawn to ambitious people", undefined],
      ["my sister prefers artsy guys", undefined],
      ["I want someone kind, not boring", undefined],
      ["I'm drawn to the ocean", undefined],
      ["I used to go for artsy guys but not anymore", undefined],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("does not count a trait after a comparison word as a want", () => {
    for (const [text, wants] of [
      ["I go for artsy types rather than adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want artsy guys instead of adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want someone artsy instead of ambitious.", [0, 0, 1, 0, 0]],
      ["I prefer artsy guys to adventurous ones.", [0, 0, 1, 0, 0]],
      ["I prefer adventurous people more than homebody types.", [1, 0, 0, 0, 0]],
      ["I want artsy guys as opposed to adventurous ones.", [0, 0, 1, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("does not count a trait after other comparison words as a want, and keeps non-comparison 'more than' reads", () => {
    for (const [text, wants] of [
      ["I go for artsy types versus adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types vs adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want artsy guys compared to adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types more often than adventurous ones.", [0, 0, 1, 0, 0]],
      ["I'm drawn to artsy people more so than adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types sooner than adventurous ones.", [0, 0, 1, 0, 0]],
      ["My type is, more than anything, adventurous.", [1, 0, 0, 0, 0]],
      ["Looking for someone who's more than a little adventurous.", [1, 0, 0, 0, 0]],
      ["My type is someone more than just ambitious.", [0, 0, 0, 1, 0]],
      ["More than anything, I go for artsy guys.", [0, 0, 1, 0, 0]],
      ["more than anything, I want adventurous people.", [1, 0, 0, 0, 0]],
      ["I want adventurous people more than anything.", [1, 0, 0, 0, 0]],
      ["I go for adventurous types more than I should.", [1, 0, 0, 0, 0]],
      ["I want artsy guys, nothing more than that.", [0, 0, 1, 0, 0]],
      ["I go for rather adventurous types.", [1, 0, 0, 0, 0]],
      ["I want someone rather artsy.", [0, 0, 1, 0, 0]],
      ["I want someone artsy, instead.", [0, 0, 1, 0, 0]],
      ["Instead, I go for adventurous types.", [1, 0, 0, 0, 0]],
      ["I prefer to date adventurous people.", [1, 0, 0, 0, 0]],
      ["I prefer adventurous people to talk to.", [1, 0, 0, 0, 0]],
      ["I prefer adventurous people, to be honest.", [1, 0, 0, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("does not count a trait after further comparison forms, and keeps 'more than' intensifiers", () => {
    for (const [text, wants] of [
      ["I want artsy guys in contrast to adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types ahead of adventurous ones.", [0, 0, 1, 0, 0]],
      ["My type is, more than ever, adventurous.", [1, 0, 0, 0, 0]],
      ["Looking for someone who's more than slightly adventurous.", [1, 0, 0, 0, 0]],
      ["My type is someone more than merely ambitious.", [0, 0, 0, 1, 0]],
      ["I want artsy guys compared with adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types as against adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want artsy guys unlike adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want adventurous people ahead of time.", [1, 0, 0, 0, 0]],
      ["Unlike adventurous ones, I go for artsy types.", [0, 0, 1, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("does not count a trait after a comparison in other forms, and keeps 'more than' degree phrases", () => {
    for (const [text, wants] of [
      ["I want artsy guys in comparison to adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types above adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types before adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want artsy guys in preference to adventurous ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types in favour of adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want artsy guys compared against adventurous ones.", [0, 0, 1, 0, 0]],
      ["I want artsy guys as compared to adventurous ones.", [0, 0, 1, 0, 0]],
      ["Looking for someone who's more than a bit adventurous.", [1, 0, 0, 0, 0]],
      ["My type is, more than usual, adventurous.", [1, 0, 0, 0, 0]],
      ["My type is, more than normal, adventurous.", [1, 0, 0, 0, 0]],
      ["Looking for someone who's more than somewhat adventurous.", [1, 0, 0, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("keeps a trait after a time or place phrase, and after 'more than' degree phrases", () => {
    // Herme's re-review at 9bcddd918: "before" / "over" / "above" /
    // "ahead of" end the object even when they open a time or place
    // phrase, and "more than" ends it before a degree phrase, so the
    // develop read of the trait after them is lost.
    for (const [text, wants] of [
      ["My type is someone who reads before bed and is artsy.", [0, 0, 1, 0, 0]],
      ["My type is someone who travels over the summer and is artsy.", [0, 0, 1, 0, 0]],
      ["Looking for someone who's more than mildly adventurous.", [1, 0, 0, 0, 0]],
      ["Looking for someone who's more than kind of adventurous.", [1, 0, 0, 0, 0]],
      ["My type is someone who lives above the bar and is artsy.", [0, 0, 1, 0, 0]],
      ["My type is someone who plans ahead of time and is artsy.", [0, 0, 1, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("does not count a trait in the compared group after a person noun", () => {
    // Herme's re-review at 13121e8d: the trait-follows guard lets a
    // rejected trait through when a person noun comes first ("over guys
    // who are adventurous"), so the compared group's trait is stored.
    for (const [text, wants] of [
      ["I go for artsy guys over guys who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over the guys who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over ones who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys before guys who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys above guys who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys ahead of guys who are adventurous.", [0, 0, 1, 0, 0]],
      // Hermes re-review round 3 at 486b285: the group list missed other
      // person words ("someone", "folks", "dudes"), quantifiers before a
      // person noun ("most guys", "other guys", "some guy") and the
      // filler ("over, like, guys"), so those rows still stored the
      // compared group's trait.
      ["I go for artsy guys over someone who is adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over folks who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over dudes who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over those who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over anyone adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over ladies who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys before boys who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys above anybody ambitious.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over partners who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over most guys who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over other guys who are adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over some guy who's adventurous.", [0, 0, 1, 0, 0]],
      ["I go for artsy guys over, like, guys who are adventurous.", [0, 0, 1, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("keeps a trait after but also", () => {
    for (const [text, wants] of [
      ["Looking for someone who's driven but also cozy.", [0, 0, 0, 1, 1]],
      ["I like adventurous people but I also go for artsy types.", [1, 0, 1, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("pins though, except and other than as object ends", () => {
    for (const [text, wants] of [
      ["I go for artsy types though homebody types are fine too.", [0, 0, 1, 0, 0]],
      ["I want artsy guys except homebody ones.", [0, 0, 1, 0, 0]],
      ["I go for artsy types other than homebody ones.", [0, 0, 1, 0, 0]],
    ] as const) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants?.value, text).toEqual(wants);
      expect(p.typeSelf, text).toBeUndefined();
    }
  });

  it("does not store a type from a want without a taste word", () => {
    for (const text of [
      "I want someone to talk to.",
      "I want a guy to fix my sink.",
      "I like tall people.",
      "I want tall people.",
    ]) {
      const p = extractSlopProfile([text]);
      expect(p.typeWants, text).toBeUndefined();
      expect(p.typeSelf, text).toBeUndefined();
    }
  });
});
