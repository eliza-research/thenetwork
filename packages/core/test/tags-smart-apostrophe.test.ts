import { describe, expect, test } from "vitest";
import { extractTagsDeterministic } from "../src/tags/extract.ts";

const CTX = { lane: "Friend", isMinor: false } as const;

describe("extractTagsDeterministic handles smart apostrophes in negation and dealbreakers", () => {
  test("curly-apostrophe negations mark avoided tags as hard avoids instead of positive preferences", () => {
    const coffee = extractTagsDeterministic("I don\u2019t want coffee", CTX).tags.find(t => t.tagId === "interest:coffee");
    expect(coffee).toMatchObject({ tagId: "interest:coffee", polarity: "avoids", filterMode: "hard" });

    const hiking = extractTagsDeterministic("I don\u2019t like hiking", CTX).tags.find(t => t.tagId === "interest:hiking");
    expect(hiking).toMatchObject({ tagId: "interest:hiking", polarity: "avoids", filterMode: "hard" });

    const bars = extractTagsDeterministic("What I don\u2019t want: coffee", CTX).tags.find(t => t.tagId === "interest:coffee");
    expect(bars).toMatchObject({ tagId: "interest:coffee", polarity: "avoids", filterMode: "hard" });
  });

  test("curly-apostrophe positive restart after a dealbreaker prefix restores positive polarity", () => {
    const res = extractTagsDeterministic("My dealbreakers: smoking, and I\u2019m into hiking", CTX);
    const hiking = res.tags.find(t => t.tagId === "interest:hiking");
    expect(hiking).toMatchObject({ tagId: "interest:hiking", polarity: "has", filterMode: "soft" });
  });

  test("curly-apostrophe language removal does not re-add the removed language", () => {
    const res = extractTagsDeterministic("I don\u2019t speak French anymore", CTX);
    expect(res.tags.find(t => t.facet === "language")).toBeUndefined();
  });

  test("curly-apostrophe self-tag clauses match straight-apostrophe equivalents beside third-party mentions", () => {
    const curlyInto = extractTagsDeterministic("I\u2019m into hiking, my friend likes chess", CTX);
    const straightInto = extractTagsDeterministic("I'm into hiking, my friend likes chess", CTX);
    expect(curlyInto.tags).toEqual(straightInto.tags);
    expect(curlyInto.tags.find(t => t.tagId === "interest:hiking")).toMatchObject({
      tagId: "interest:hiking",
      polarity: "has",
      filterMode: "soft",
    });

    const curlyNeg = extractTagsDeterministic("I don\u2019t love coffee, my sister likes tea", CTX);
    const straightNeg = extractTagsDeterministic("I don't love coffee, my sister likes tea", CTX);
    expect(curlyNeg.tags).toEqual(straightNeg.tags);
    expect(curlyNeg.tags.find(t => t.tagId === "interest:coffee")).toMatchObject({
      tagId: "interest:coffee",
      polarity: "avoids",
      filterMode: "hard",
    });
  });
});
