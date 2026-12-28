import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

describe("extractTagsDeterministic tag words spelled with spaces between letters", () => {
  it("reads a spaced tag word like its plain spelling", () => {
    expect(fmt("love w i n e")).toBe("interest:wine|has|soft");
    expect(fmt("w i n e")).toBe("interest:wine|has|soft");
    expect(fmt("c o f f e e")).toBe("interest:coffee|has|soft");
    expect(fmt("b o u l d e r i n g")).toBe("interest:bouldering|has|soft");
    expect(fmt("n a t u r a l w i n e")).toBe("interest:wine|has|soft");
    expect(fmt("s m o k e r")).toBe("lifestyle:smokes|has|soft");
    expect(fmt("v e g a n")).toBe("lifestyle:vegan|has|soft");
    expect(fmt("love a i")).toBe("interest:ai|has|soft");
  });
  it("reads cues next to a spaced tag word", () => {
    expect(fmt("never w i n e")).toBe("interest:wine|avoids|hard");
    expect(fmt("dealbreaker: w i n e")).toBe("interest:wine|avoids|hard");
    expect(fmt("I love w i n e and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
  it("does not join initials, non-words or plain spellings", () => {
    expect(fmt("i live in u s a")).toBe("(no tags)");
    expect(fmt("j r r tolkien")).toBe("(no tags)");
    expect(fmt("i love wine")).toBe("interest:wine|has|soft");
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("natural wine")).toBe("interest:wine|has|soft");
  });
});
