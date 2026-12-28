import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";
import { normalizeTagPhrase } from "../src/tags/canonicalize.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

describe("extractTagsDeterministic tag words spelled in leet", () => {
  it("reads a leet tag word like its plain spelling", () => {
    expect(fmt("love w1ne")).toBe("interest:wine|has|soft"); // 1 for i
    expect(fmt("w1ne")).toBe("interest:wine|has|soft");
    expect(fmt("love c0ffee")).toBe("interest:coffee|has|soft"); // 0 for o
    expect(fmt("v3g@n")).toBe("lifestyle:vegan|has|soft"); // 3 for e, @ for a
    expect(fmt("m0n0gamy")).toBe("love_preference:monogamous|has|soft"); // 0 for o x2
    expect(fmt("b0uldering")).toBe("interest:bouldering|has|soft");
    expect(fmt("sm0ker")).toBe("lifestyle:smokes|has|soft");
    expect(fmt("cl1mbing")).toBe("interest:climbing|has|soft");
  });
  it("reads cues next to a leet tag word", () => {
    expect(fmt("never w1ne")).toBe("interest:wine|avoids|hard");
    expect(fmt("dealbreaker: w1ne")).toBe("interest:wine|avoids|hard");
    expect(fmt("I love w1ne and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
  it("keeps plain spellings and digit aliases unchanged", () => {
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("love coffee")).toBe("interest:coffee|has|soft");
    expect(fmt("love wine!")).toBe("interest:wine|has|soft");
    expect(fmt("I love wine and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
    // Housing is not allowed in the Love lane on base either — this locks
    // the no-change behaviour, not a tag expectation.
    expect(fmt("1br")).toBe("(no tags)");
    expect(fmt("a24")).toBe("interest:film|has|soft");
  });
});

describe("normalizeTagPhrase leet folding", () => {
  it("folds a leet character between two letters back to its letter", () => {
    expect(normalizeTagPhrase("w1ne")).toBe("wine");
    expect(normalizeTagPhrase("c0ffee")).toBe("coffee");
    expect(normalizeTagPhrase("v3g@n")).toBe("vegan");
    expect(normalizeTagPhrase("m0n0gamy")).toBe("monogamy");
    expect(normalizeTagPhrase("b0uldering")).toBe("bouldering");
    expect(normalizeTagPhrase("w!ne")).toBe("wine");
    expect(normalizeTagPhrase("wine")).toBe("wine");
  });
  it("leaves digit aliases, trailing punctuation and doubled leet alone", () => {
    expect(normalizeTagPhrase("1br")).toBe("1br");
    expect(normalizeTagPhrase("2br")).toBe("2br");
    expect(normalizeTagPhrase("a24")).toBe("a24");
    expect(normalizeTagPhrase("35mm photography")).toBe("35mm photography");
    expect(normalizeTagPhrase("no 420")).toBe("no 420");
    expect(normalizeTagPhrase("love wine!")).toBe("love wine");
    expect(normalizeTagPhrase("l33t")).toBe("l33t");
  });
});
