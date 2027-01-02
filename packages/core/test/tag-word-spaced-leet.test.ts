import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

describe("extractTagsDeterministic tag words spelled spaced and in leet", () => {
  it("reads a spaced tag word with a leet letter like its plain spelling", () => {
    expect(fmt("love w 1 n e")).toBe("interest:wine|has|soft");
    expect(fmt("w 1 n e")).toBe("interest:wine|has|soft");
    expect(fmt("love c 0 f f e e")).toBe("interest:coffee|has|soft");
    expect(fmt("c 0 f f e e")).toBe("interest:coffee|has|soft");
    expect(fmt("v 3 g a n")).toBe("lifestyle:vegan|has|soft");
    expect(fmt("m 0 n o g a m y")).toBe("love_preference:monogamous|has|soft");
    expect(fmt("b 0 u l d e r i n g")).toBe("interest:bouldering|has|soft");
    expect(fmt("s m 0 k e r")).toBe("lifestyle:smokes|has|soft");
    expect(fmt("c l 1 m b i n g")).toBe("interest:climbing|has|soft");
    expect(fmt("n a t u r a l w 1 n e")).toBe("interest:wine|has|soft");
  });
  it("reads cues next to a spaced leet tag word", () => {
    expect(fmt("never w 1 n e")).toBe("interest:wine|avoids|hard");
    expect(fmt("dealbreaker: w 1 n e")).toBe("interest:wine|avoids|hard");
    expect(fmt("I love w 1 n e and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
    expect(fmt("love w 1 n e and c 0 f f e e")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
  it("does not fix plain spaced letters, unspaced leet or spaced digit aliases", () => {
    // Plain spaced letters stay for the spaced-letter fix; unspaced leet
    // stays for the leet fix; a spaced digit alias is not joined.
    expect(fmt("love w i n e")).toBe("(no tags)");
    expect(fmt("w i n e")).toBe("(no tags)");
    expect(fmt("love w1ne")).toBe("(no tags)");
    expect(fmt("love c0ffee")).toBe("(no tags)");
    expect(fmt("a 2 4")).toBe("(no tags)");
    expect(fmt("i live in u s a")).toBe("(no tags)");
    expect(fmt("j r r tolkien")).toBe("(no tags)");
    expect(fmt("w 1 n")).toBe("(no tags)");
    expect(fmt("l 3 3 t")).toBe("(no tags)");
    expect(fmt("i love wine")).toBe("interest:wine|has|soft");
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("natural wine")).toBe("interest:wine|has|soft");
    expect(fmt("1br")).toBe("(no tags)");
    expect(fmt("love wine!")).toBe("interest:wine|has|soft");
    expect(fmt("I love wine and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
});
