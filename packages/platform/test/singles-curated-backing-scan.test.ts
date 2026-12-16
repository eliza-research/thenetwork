import { describe, expect, test } from "vitest";
import type { Clock } from "@thenetwork/core";
import {
  LumaEventsProvider,
  SinglesCuratedEventsProvider,
  type ExternalRecFetchContext,
} from "../src/external-recs/index.ts";

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);
const fixedClock: Clock = { now: () => NOW };

function lumaCityHtml(): string {
  const generic = Array.from({ length: 30 }, (_, i) => ({
    "@type": "Event",
    name: `Founders Demo Night ${i + 1}`,
    description: "Lightning talks and product demos.",
    url: `https://lu.ma/founders-demo-${i + 1}`,
    startDate: "2026-12-20T00:00:00Z",
    location: { "@type": "Place", name: "Demo Hall" },
  }));
  const singles = {
    "@type": "Event",
    name: "Williamsburg Singles Mixer",
    description: "A curated singles night for people in their 20s and 30s.",
    url: "https://lu.ma/williamsburg-singles-mixer",
    startDate: "2026-12-20T00:00:00Z",
    location: { "@type": "Place", name: "Mixer Hall" },
  };
  return `<html><head><script type="application/ld+json">${JSON.stringify([...generic, singles])}</script></head></html>`;
}

describe("SinglesCuratedEventsProvider backing scan", () => {
  test("finds a singles event listed after generic events on the fetched Luma city page", async () => {
    const ctx: ExternalRecFetchContext = {
      clock: fixedClock,
      env: { LUMA_PUBLIC_CITY_DISCOVERY: "1" },
      userAgent: "TheNetworkTest/1.0",
      timeoutMs: 5_000,
      maxResponseBytes: 1024 * 1024,
      allowLiveNetwork: false,
      fetchImpl: async () =>
        new Response(lumaCityHtml(), { status: 200, headers: { "content-type": "text/html" } }),
    };

    const res = await new SinglesCuratedEventsProvider({
      backingProviders: [new LumaEventsProvider()],
    }).fetchCandidates(
      {
        city: "nyc",
        domain: "dating",
        kind: "ExtDatingSingles",
        audienceCeiling: "AudienceAdult18",
        publicTags: [],
        limit: 5,
      },
      ctx,
    );

    expect(res.ok).toBe(true);
    expect(res.candidates.map(c => c.title)).toEqual(["Williamsburg Singles Mixer"]);
  });
});
