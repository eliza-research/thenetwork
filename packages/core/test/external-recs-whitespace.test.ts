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

describe("screenExternalRecommendation whitespace normalisation", () => {
  test("internal whitespace in title, summary and venue collapses", () => {
    const screened = screenExternalRecommendation(
      {
        ...candidate,
        title: "  Weekend\n\n  Reading   Club ",
        summary: "Quiet   Sunday\n reading session.",
        venue: "Central\n  Library",
      },
      "nyc",
      new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0)),
    );
    expect(screened.ok).toBe(true);
    if (screened.ok) {
      expect(screened.rec.title).toBe("Weekend Reading Club");
      expect(screened.rec.summary).toBe("Quiet Sunday reading session.");
      expect(screened.rec.venue).toBe("Central Library");
    }
  });

  test("spacing variants of the same listing hash identically", () => {
    const clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
    const plain = screenExternalRecommendation(candidate, "nyc", clock);
    const spaced = screenExternalRecommendation(
      { ...candidate, title: "Weekend  Reading\nClub", summary: "Quiet Sunday  reading session." },
      "nyc",
      clock,
    );
    expect(plain.ok && spaced.ok && plain.simHash === spaced.simHash).toBe(true);
  });
});

test("normalizing venue or listing copy cannot erase an age limit at a line break", () => {
  for (const part of ["title", "summary", "venue"]) {
    const screened = screenExternalRecommendation({
      ...candidate,
      provider: "municipal_opendata",
      kind: "ExtPublicMunicipalEvent",
      url: "https://www.nycgovparks.org/events/2026/11/sketch-walk",
      vettedAllAges: true,
      [part]: "Reading club 21+\ntickets left",
    }, "nyc", new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0)));
    expect(screened, part).toMatchObject({ ok: true, rec: { audienceCeiling: "AudienceAdult21", vettedAllAges: false } });
  }
});
