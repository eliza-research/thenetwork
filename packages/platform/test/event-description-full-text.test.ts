import { describe, expect, test } from "vitest";
import type { Clock, SanitizedExternalQuery } from "@thenetwork/core";
import {
  MeetupEventsProvider,
  parseEventbriteCityJsonLd,
  parseLumaPublicCityHtml,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 14, 0, 0);
const fixedClock: Clock = { now: () => NOW };
const query: SanitizedExternalQuery = {
  city: "nyc",
  domain: "friendship",
  kind: "ExtPublicEvent",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 5,
};
const pitch =
  "We gather near the river for a relaxed afternoon together. ".repeat(5);
const description = pitch + "Then casual rapid chess matches for everyone.";

function jsonLdHtml(event: Record<string, unknown>): string {
  return `<html><script type="application/ld+json">${JSON.stringify(event)}</script></html>`;
}

describe("event providers tag from the full description, not the snippet", () => {
  test("Meetup tags interest stated past the 220-char summary", async () => {
    expect(pitch.length).toBeGreaterThan(220);
    const fetchMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: {
            keywordSearch: {
              edges: [
                {
                  node: {
                    result: {
                      id: "meetup-full-1",
                      title: "Weekend gathering",
                      eventUrl: "https://www.meetup.com/example/events/1/",
                      dateTime: "2026-12-20T18:00:00Z",
                      description,
                      venue: { name: "Riverside Hall", city: "New York" },
                    },
                  },
                },
              ],
            },
          },
        }),
        { status: 200 },
      );
    const ctx: ExternalRecFetchContext = {
      clock: fixedClock,
      env: { MEETUP_OAUTH_ACCESS_TOKEN: "test-token" },
      userAgent: "TheNetworkTest/1.0",
      timeoutMs: 5_000,
      maxResponseBytes: 512 * 1024,
      allowLiveNetwork: false,
      fetchImpl: fetchMock,
    };
    const res = await new MeetupEventsProvider().fetchCandidates(query, ctx);
    expect(res.ok).toBe(true);
    expect(res.candidates).toHaveLength(1);
    expect(res.candidates[0]!.tags).toContain("interest:chess");
    expect(res.candidates[0]!.summary.length).toBeLessThanOrEqual(220);
  });

  test("Luma public JSON-LD tags interest stated past the snippet", () => {
    const html = jsonLdHtml({
      "@type": "Event",
      name: "Weekend gathering",
      description,
      url: "https://lu.ma/weekend-gathering",
      startDate: "2026-12-20T18:00:00Z",
      location: { name: "Riverside Hall" },
    });
    const candidates = parseLumaPublicCityHtml(html, "nyc", query, 3_600_000, NOW);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.tags).toContain("interest:chess");
    expect(candidates[0]!.summary.length).toBeLessThanOrEqual(220);
  });

  test("Eventbrite public JSON-LD tags interest stated past the snippet", () => {
    const html = jsonLdHtml({
      "@type": "Event",
      name: "Weekend gathering",
      description,
      url: "https://www.eventbrite.com/e/weekend-gathering-1",
      startDate: "2026-12-20T18:00:00Z",
      location: { name: "Riverside Hall" },
    });
    const candidates = parseEventbriteCityJsonLd(html, "nyc", query, 3_600_000, NOW);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.tags).toContain("interest:chess");
    expect(candidates[0]!.summary.length).toBeLessThanOrEqual(220);
  });
});
