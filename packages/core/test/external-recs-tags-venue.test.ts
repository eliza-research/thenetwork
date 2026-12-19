import { describe, expect, test } from "vitest";
import { SimClock } from "../src/clock.ts";
import { screenExternalRecommendation } from "../src/externalRecs.ts";

const candidate = {
  id: "reading-club-1",
  provider: "meetup" as const,
  kind: "ExtPublicEvent" as const,
  domain: "friendship" as const,
  title: "Weekend Reading Club",
  summary: "Quiet Sunday reading session.",
  url: "https://www.meetup.com/nyc-books/events/101/",
};

describe("screenExternalRecommendation tag and venue normalisation", () => {
  test("tags are trimmed, lowercased and deduped; a whitespace-only venue is absent", () => {
    const screened = screenExternalRecommendation(
      { ...candidate, tags: [" Jazz ", "jazz", "JAZZ", " Books", ""], venue: "   " },
      "nyc",
      new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0)),
    );
    expect(screened.ok).toBe(true);
    if (screened.ok) {
      expect(screened.rec.tags).toEqual(["books", "jazz"]);
      expect(screened.rec.venue).toBeUndefined();
    }
  });

  test("a real venue is kept, trimmed", () => {
    const screened = screenExternalRecommendation(
      { ...candidate, tags: ["books"], venue: "  Central Library  " },
      "nyc",
      new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0)),
    );
    expect(screened.ok).toBe(true);
    if (screened.ok) expect(screened.rec.venue).toBe("Central Library");
  });
});
