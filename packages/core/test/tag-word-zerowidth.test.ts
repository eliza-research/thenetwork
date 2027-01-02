import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";
import { normalizeTagPhrase } from "../src/tags/canonicalize.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

// U+200B zero-width space, U+200C zero-width non-joiner, U+200D zero-width
// joiner, U+FEFF byte-order mark, U+2060 word joiner, U+00AD soft hyphen.
const ZWSP = "\u200b";
const ZWNJ = "\u200c";
const ZWJ = "\u200d";
const BOM = "\ufeff";
const WJ = "\u2060";
const SHY = "\u00ad";

describe("extractTagsDeterministic tag words split by an invisible format character", () => {
  it("reads a zero-width tag word like its plain spelling", () => {
    expect(fmt(`love w${ZWSP}ine`)).toBe("interest:wine|has|soft");
    expect(fmt(`I love w${ZWSP}ine and coffee`)).toBe(
      "interest:wine|has|soft, interest:coffee|has|soft",
    );
    expect(fmt(`love c${ZWSP}offee`)).toBe("interest:coffee|has|soft");
    expect(fmt(`love b${ZWSP}ouldering`)).toBe("interest:bouldering|has|soft");
    expect(fmt(`sm${ZWSP}oker`)).toBe("lifestyle:smokes|has|soft");
    expect(fmt(`v${ZWSP}egan`)).toBe("lifestyle:vegan|has|soft");
    expect(fmt(`love natural w${ZWSP}ine`)).toBe("interest:wine|has|soft");
  });
  it("reads every invisible format character the same way", () => {
    expect(fmt(`love w${ZWNJ}ine`)).toBe("interest:wine|has|soft");
    expect(fmt(`love w${ZWJ}ine`)).toBe("interest:wine|has|soft");
    expect(fmt(`love w${BOM}ine`)).toBe("interest:wine|has|soft");
    expect(fmt(`love w${WJ}ine`)).toBe("interest:wine|has|soft");
    expect(fmt(`love w${SHY}ine`)).toBe("interest:wine|has|soft");
  });
  it("reads cues next to a zero-width tag word", () => {
    expect(fmt(`never w${ZWSP}ine`)).toBe("interest:wine|avoids|hard");
  });
  it("keeps plain spellings and digit aliases unchanged", () => {
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("love coffee")).toBe("interest:coffee|has|soft");
    expect(fmt("I love wine and coffee")).toBe(
      "interest:wine|has|soft, interest:coffee|has|soft",
    );
    expect(fmt("1br")).toBe("(no tags)");
    expect(fmt("a24")).toBe("interest:film|has|soft");
  });
});

describe("normalizeTagPhrase invisible format characters", () => {
  it("deletes a format character inside a tag word instead of splitting it", () => {
    expect(normalizeTagPhrase(`w${ZWSP}ine`)).toBe("wine");
    expect(normalizeTagPhrase(`w${ZWNJ}ine`)).toBe("wine");
    expect(normalizeTagPhrase(`w${ZWJ}ine`)).toBe("wine");
    expect(normalizeTagPhrase(`w${BOM}ine`)).toBe("wine");
    expect(normalizeTagPhrase(`w${WJ}ine`)).toBe("wine");
    expect(normalizeTagPhrase(`w${SHY}ine`)).toBe("wine");
    expect(normalizeTagPhrase(`c${ZWSP}offee`)).toBe("coffee");
    expect(normalizeTagPhrase(`natural w${ZWSP}ine`)).toBe("natural wine");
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
