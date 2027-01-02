import { describe, expect, it } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

const CTX = { lane: "Love", isMinor: false } as const;
const fmt = (text: string) =>
  extractTagsDeterministic(text, CTX).tags
    .map((t) => `${t.tagId}|${t.polarity}|${t.filterMode}`)
    .join(", ") || "(no tags)";

describe("extractTagsDeterministic tag words spelled with dots between letters", () => {
  it("reads a dot-separated tag word like its plain spelling", () => {
    expect(fmt("love w.i.n.e")).toBe("interest:wine|has|soft");
    expect(fmt("love c.o.f.f.e.e")).toBe("interest:coffee|has|soft");
    expect(fmt("love w.i.ne")).toBe("interest:wine|has|soft");
    expect(fmt("love wi.ne")).toBe("interest:wine|has|soft");
    expect(fmt("love w.ine")).toBe("interest:wine|has|soft");
    expect(fmt("love cl.i.m.b.i.n.g")).toBe("interest:climbing|has|soft");
    expect(fmt("love w.i.n.e and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
  it("reads dot-separated cue words, so negation and hard filters are not missed", () => {
    expect(fmt("n.e.v.e.r wine")).toBe("interest:wine|avoids|hard");
    expect(fmt("d.e.a.l.b.r.e.a.k.e.r: monogamy")).toBe("love_preference:monogamous|avoids|hard");
    expect(fmt("I'm n.o.t allergic to cats")).toBe("(no tags)");
  });
  it("does not fix other spellings and does not join sentence boundaries", () => {
    // Plain spaced letters stay for the spaced-letter fix; unspaced leet
    // stays for the leet fix; a chunk-split spelling stays for the chunk fix.
    expect(fmt("love w i n e")).toBe("(no tags)");
    expect(fmt("love w1ne")).toBe("(no tags)");
    expect(fmt("love w-i-ne")).toBe("(no tags)");
    expect(fmt("e.g. wine")).toBe("interest:wine|has|soft");
    expect(fmt("U.S.A.")).toBe("(no tags)");
    expect(fmt("love wine. Coffee is great")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
    expect(fmt("Mr. Smith loves wine")).toBe("interest:wine|has|soft");
    expect(fmt("love wine")).toBe("interest:wine|has|soft");
    expect(fmt("love wine!")).toBe("interest:wine|has|soft");
    expect(fmt("I love wine and coffee")).toBe("interest:wine|has|soft, interest:coffee|has|soft");
  });
});
