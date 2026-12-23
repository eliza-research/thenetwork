import { expect, test } from "vitest";
import { parseLumaPublicCityHtml } from "../src/external-recs/events.ts";

const query = {
  city: "nyc" as const,
  domain: "friendship" as const,
  kind: "ExtPublicEvent" as const,
  publicTags: [],
  audienceCeiling: "AudienceAdult18" as const,
  limit: 5,
};

function html(urls: string[]): string {
  const events = urls.map((url, index) => ({
    "@type": "Event",
    name: `Future Event ${index + 1}`,
    description: "A future public event",
    url,
    startDate: "2027-01-15T18:00:00Z",
    location: { name: "Community Hall" },
  }));
  return `<html><script type="application/ld+json">${JSON.stringify(events)}</script></html>`;
}

test("the same Luma event in ordinary URL spellings is one canonical candidate", () => {
  const parsed = parseLumaPublicCityHtml(html([
    "http://lu.ma/future-coffee?utm_source=city",
    "//www.lu.ma/future-coffee/",
    "https://evil.example/future-coffee",
    "https://lu.ma:8443/future-coffee",
    "https://lu.ma/AbC123",
    "/future-pottery",
  ]), "nyc", query, 3_600_000, Date.UTC(2026, 11, 15));
  expect(parsed.map(candidate => candidate.url)).toEqual([
    "https://lu.ma/future-coffee",
    "https://lu.ma/AbC123",
    "https://lu.ma/future-pottery",
  ]);
  expect(new Set(parsed.map(candidate => candidate.id)).size).toBe(parsed.length);
});

test("a canonical Luma event still parses", () => {
  const parsed = parseLumaPublicCityHtml(html(["https://lu.ma/future-coffee"]), "nyc", query, 3_600_000, Date.UTC(2026, 11, 15));
  expect(parsed.map(candidate => candidate.url)).toEqual(["https://lu.ma/future-coffee"]);
});
