import { describe, expect, test } from "vitest";
import { parseLumaPublicCityHtml } from "../src/external-recs/events.ts";

const query = {
  city: "nyc",
  domain: "friendship",
  kind: "ExtPublicEvent",
  publicTags: [],
  audienceCeiling: "AudienceAdult18",
  limit: 10,
} as const;

function page(events: unknown[]): string {
  return `<html><script type="application/ld+json">${JSON.stringify(events)}</script></html>`;
}

function event(name: string, url: string): Record<string, unknown> {
  return {
    "@type": "Event",
    name,
    url,
    startDate: "2099-01-01T19:00:00-05:00",
    location: { "@type": "Place", name: "Brooklyn Hall" },
  };
}

describe("Luma URL canonicalization", () => {
  test("http and host-prefixed Luma URLs become the https event page, not a nested slug", () => {
    const candidates = parseLumaPublicCityHtml(
      page([
        event("Http Luma Night", "http://lu.ma/http-night"),
        event("Www Http Luma Night", "http://www.lu.ma/www-night"),
        event("Protocol Relative Luma Night", "//lu.ma/relative-night"),
        event("Host Prefixed Luma Night", "lu.ma/host-night"),
        event("Https Luma Night", "https://lu.ma/https-night"),
        event("Slug Luma Night", "slug-night"),
        event("Slashed Slug Luma Night", "/slashed-night"),
      ]),
      "nyc",
      query,
      3600,
    );

    expect(candidates.map(c => c.url)).toEqual([
      "https://lu.ma/http-night",
      "https://lu.ma/www-night",
      "https://lu.ma/relative-night",
      "https://lu.ma/host-night",
      "https://lu.ma/https-night",
      "https://lu.ma/slug-night",
      "https://lu.ma/slashed-night",
    ]);
  });
});
