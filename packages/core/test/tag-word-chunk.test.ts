import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

describe("extractTagsDeterministic tag words split into chunks", () => {
  it("reads a tag word split into multi-letter chunks like its plain spelling", () => {
    expect(fmt("love w-i-ne")).toBe("interest:wine|has|soft");
    expect(fmt("love wi-ne")).toBe("interest:wine|has|soft");
    expect(fmt("love w-ine")).toBe("interest:wine|has|soft");
    expect(fmt("love win-e")).toBe("interest:wine|has|soft");
    expect(fmt("love w💔ine")).toBe("interest:wine|has|soft");
    expect(fmt("love wi💔ne")).toBe("interest:wine|has|soft");
    expect(fmt("love cl-i-m-b-i-n-g")).toBe("interest:climbing|has|soft");
    expect(fmt("love c-l-i-m-b-i-n-g")).toBe("interest:climbing|has|soft");
    expect(fmt("love b-o-u-l-d-e-r-i-n-g")).toBe("interest:bouldering|has|soft");
    expect(fmt("love cl 1 m b i n g")).toBe("interest:climbing|has|soft");
    expect(fmt("love c l 1 m b i n g")).toBe("interest:climbing|has|soft");
    expect(fmt("love b0ulder ing")).toBe("interest:bouldering|has|soft");
  });
  it("reads cues next to a chunk-split tag word", () => {
    expect(fmt("never w-i-ne")).toBe("interest:wine|avoids|hard");
    expect(fmt("dealbreaker: w-i-ne")).toBe("interest:wine|avoids|hard");
    expect(fmt("I love w-i-ne and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
  it("also reads plain spaced letters, which the narrower spaced join covered", () => {
    // This generalizes the spaced-letter join, so plain spaced spellings
    // read as tags here too (previously #30241's half of the family).
    expect(fmt("love w i n e")).toBe("interest:wine|has|soft");
    expect(fmt("I love w i n e and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
    expect(fmt("never w i n e")).toBe("interest:wine|avoids|hard");
  });
  it("does not join hyphenated phrases, digit aliases or other spellings", () => {
    expect(fmt("love plant-based")).toBe("lifestyle:vegan|has|soft");
    expect(fmt("love w1ne")).toBe("(no tags)");
    expect(fmt("love cl1mbing")).toBe("(no tags)");
    expect(fmt("love w.i.n.e")).toBe("(no tags)");
    expect(fmt("a 2 4")).toBe("(no tags)");
    expect(fmt("i live in u s a")).toBe("(no tags)");
    expect(fmt("j r r tolkien")).toBe("(no tags)");
    expect(fmt("1br")).toBe("(no tags)");
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("love wine!")).toBe("interest:wine|has|soft");
    expect(fmt("I love wine and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
});
