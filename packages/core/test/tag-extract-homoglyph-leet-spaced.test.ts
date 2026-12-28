import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

describe("extractTagsDeterministic homoglyph, leet and spaced cue spellings", () => {
  it("reads a negated allergy as no tag, like the plain spelling", () => {
    expect(fmt("I'm not allergic to cats")).toBe("(no tags)");
    expect(fmt("I'm n\u043et allergic to cats")).toBe("(no tags)"); // Cyrillic о
    expect(fmt("I'm n0t allergic to cats")).toBe("(no tags)");
    expect(fmt("I'm n o t allergic to cats")).toBe("(no tags)");
  });
  it("reads a negated wine cue as avoids|hard", () => {
    expect(fmt("never wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("n\u0435ver wine")).toBe("interest:wine|avoids|hard"); // Cyrillic е
    expect(fmt("n3ver wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("n e v e r wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("n\u043e wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("n0 wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("n o wine")).toBe("interest:wine|avoids|hard");
  });
  it("reads a dealbreaker cue as hard, and a negated one as soft", () => {
    expect(fmt("dealbreaker: wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("d\u0435albreaker: wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("d3albreaker: wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("d e a l b r e a k e r: wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("wine, it's a dealbreaker")).toBe("interest:wine|has|hard");
    expect(fmt("wine, it's a d\u0435albreaker")).toBe("interest:wine|has|hard");
    expect(fmt("wine, it's a \uff44\uff45\uff41\uff4c\uff42\uff52\uff45\uff41\uff4b\uff45\uff52")).toBe("interest:wine|has|hard");
    expect(fmt("str\u0456ctly wine")).toBe("interest:wine|has|hard"); // Cyrillic і
    expect(fmt("wine is not a dealbreaker")).toBe("interest:wine|has|soft");
    expect(fmt("wine is n\u043et a dealbreaker")).toBe("interest:wine|has|soft");
  });
  it("reads a seek cue as wants", () => {
    expect(fmt("seeking wine")).toBe("interest:wine|wants|soft");
    expect(fmt("s\u0435\u0435king wine")).toBe("interest:wine|wants|soft");
  });
  it("reads a language-removal cue as no tag", () => {
    expect(fmt("stopped speaking Spanish")).toBe("(no tags)");
    expect(fmt("st\u043epped speaking Spanish")).toBe("(no tags)");
    expect(fmt("d\u043en't speak Spanish")).toBe("(no tags)");
  });
  it("keeps benign controls unchanged", () => {
    expect(fmt("I am allergic to cats")).toBe("pet:cat_allergy|avoids|hard");
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("n\u043e smoking, love wine")).toBe("interest:wine|has|soft");
  });
});
