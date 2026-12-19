import { describe, expect, test } from "vitest";
import type { Clock } from "@thenetwork/core";
import {
  EventbriteEventsProvider,
  LumaEventsProvider,
  SinglesCuratedEventsProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const fixedClock: Clock = { now: () => NOW };

function cityHtml(eventUrl: (slug: string) => string): string {
  const generic = Array.from({ length: 30 }, (_, i) => ({
    "@type": "Event",
    name: `Founders Demo Night ${i + 1}`,
    description: "Lightning talks and product demos.",
    url: eventUrl(`founders-demo-${i + 1}`),
    startDate: "2026-12-20T00:00:00Z",
    location: { "@type": "Place", name: "Demo Hall" },
  }));
  const singles = {
    "@type": "Event",
    name: "Williamsburg Singles Mixer",
    description: "A curated singles night for people in their 20s and 30s.",
    url: eventUrl("williamsburg-singles-mixer"),
    startDate: "2026-12-20T00:00:00Z",
    location: { "@type": "Place", name: "Mixer Hall" },
  };
  return `<html><head><script type="application/ld+json">${JSON.stringify([...generic, singles])}</script></head></html>`;
}

function ctxWith(html: string, env: Record<string, string>): ExternalRecFetchContext {
  return {
    clock: fixedClock,
    env,
    userAgent: "TheNetworkTest/1.0",
    timeoutMs: 5_000,
    maxResponseBytes: 1024 * 1024,
    allowLiveNetwork: false,
    fetchImpl: async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html" } }),
  };
}

const query = {
  city: "nyc",
  domain: "love",
  kind: "ExtLoveSingles",
  audienceCeiling: "AudienceAdult18",
  publicTags: [],
  limit: 5,
} as const;

describe("SinglesCuratedEventsProvider backing scan", () => {
  test("finds a singles event listed after generic events on the fetched Luma city page", async () => {
    const res = await new SinglesCuratedEventsProvider({
      backingProviders: [new LumaEventsProvider()],
    }).fetchCandidates(
      query,
      ctxWith(cityHtml(slug => `https://lu.ma/${slug}`), { LUMA_PUBLIC_CITY_DISCOVERY: "1" }),
    );

    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.title)).toEqual(["Williamsburg Singles Mixer"]);
  });

  test("finds a singles event listed after generic events on the fetched Eventbrite city page", async () => {
    const res = await new SinglesCuratedEventsProvider({
      backingProviders: [new EventbriteEventsProvider()],
    }).fetchCandidates(
      query,
      ctxWith(cityHtml(slug => `https://www.eventbrite.com/e/${slug}-tickets-123`), {
        EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1",
      }),
    );

    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.title)).toEqual(["Williamsburg Singles Mixer"]);
  });
});
