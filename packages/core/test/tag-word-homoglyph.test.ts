import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";
import { normalizeTagPhrase } from "../src/tags/canonicalize.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

describe("extractTagsDeterministic tag words spelled with homoglyphs", () => {
  it("reads a homoglyph tag word like its plain spelling", () => {
    expect(fmt("love w\u0456ne")).toBe("interest:wine|has|soft"); // Cyrillic і
    expect(fmt("w\u0456ne")).toBe("interest:wine|has|soft");
    expect(fmt("love c\u03bfffee")).toBe("interest:coffee|has|soft"); // Greek ο
    expect(fmt("natural w\u0456ne")).toBe("interest:wine|has|soft");
    expect(fmt("b\u043euldering")).toBe("interest:bouldering|has|soft"); // Cyrillic о
    expect(fmt("sm\u043eker")).toBe("lifestyle:smokes|has|soft"); // Cyrillic о
    expect(fmt("veg\u0430n")).toBe("lifestyle:vegan|has|soft"); // Cyrillic а
    expect(fmt("love \u{1d21}ine")).toBe("interest:wine|has|soft"); // small capital ᴡ
    expect(fmt("m\u043en\u043egamy")).toBe("love_preference:monogamous|has|soft"); // Cyrillic о x2
  });
  it("reads cues next to a homoglyph tag word", () => {
    expect(fmt("never w\u0456ne")).toBe("interest:wine|avoids|hard");
    expect(fmt("dealbreaker: w\u0456ne")).toBe("interest:wine|avoids|hard");
    expect(fmt("I love w\u0456ne and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
    expect(fmt("love w\u0456ne, hate beer")).toBe("interest:wine|has|soft");
  });
  it("reads a homoglyph inside a negated multi-word alias like the plain spelling", () => {
    expect(fmt("n\u043e smoking, love wine")).toBe("lifestyle:no_smoking|avoids|hard, interest:wine|has|soft");
  });
  it("keeps plain spellings unchanged", () => {
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("love coffee")).toBe("interest:coffee|has|soft");
    expect(fmt("natural wine")).toBe("interest:wine|has|soft");
    expect(fmt("bouldering")).toBe("interest:bouldering|has|soft");
    expect(fmt("smoker")).toBe("lifestyle:smokes|has|soft");
    expect(fmt("vegan")).toBe("lifestyle:vegan|has|soft");
    expect(fmt("love \uff57ine")).toBe("interest:wine|has|soft"); // fullwidth w — NFKC already folds this
    expect(fmt("monogamy")).toBe("love_preference:monogamous|has|soft");
    expect(fmt("never wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("dealbreaker: wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("I am allergic to cats")).toBe("pet:cat_allergy|avoids|hard");
    expect(fmt("I love wine and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
});

describe("normalizeTagPhrase homoglyph folding", () => {
  it("maps look-alike letters to Latin instead of splitting the word", () => {
    expect(normalizeTagPhrase("w\u0456ne")).toBe("wine");
    expect(normalizeTagPhrase("c\u03bfffee")).toBe("coffee");
    expect(normalizeTagPhrase("b\u043euldering")).toBe("bouldering");
    expect(normalizeTagPhrase("wine")).toBe("wine");
  });
});
