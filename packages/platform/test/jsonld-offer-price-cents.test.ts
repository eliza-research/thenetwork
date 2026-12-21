import { describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import {
  LumaEventsProvider,
  parseEventbriteCityJsonLd,
  parseLumaPublicCityHtml,
} from "../src/external-recs/events.ts";
import type { ExternalRecProvider } from "../src/external-recs/types.ts";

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

function event(name: string, url: string, offers?: unknown): Record<string, unknown> {
  return {
    "@type": "Event",
    name,
    url,
    startDate: "2099-01-01T19:00:00-05:00",
    location: { "@type": "Place", name: "Brooklyn Hall" },
    ...(offers === undefined ? {} : { offers }),
  };
}

describe("JSON-LD offer prices", () => {
  test("Luma candidates carry the cheapest valid USD offer in cents", () => {
    const candidates = parseLumaPublicCityHtml(
      page([
        event("Paid Luma Night", "https://lu.ma/paid-night", {
          "@type": "Offer",
          price: 25,
          priceCurrency: "usd",
          availability: "https://schema.org/InStock",
        }),
        event("Free Luma Morning", "https://lu.ma/free-morning", {
          "@type": "Offer",
          price: 0,
          priceCurrency: "USD",
        }),
        event("Tiered Luma Social", "https://lu.ma/tiered-social", [
          { "@type": "Offer", price: 30, priceCurrency: "USD" },
          { "@type": "Offer", price: "12.50", priceCurrency: "USD" },
        ]),
        event("String Price Luma Talk", "https://lu.ma/string-price", {
          "@type": "Offer",
          price: "19.99",
          priceCurrency: "USD",
        }),
        event("Sold Out Tier Luma Social", "https://lu.ma/sold-out-tier", [
          {
            "@type": "Offer",
            price: 10,
            priceCurrency: "USD",
            availability: "https://schema.org/SoldOut",
          },
          {
            "@type": "Offer",
            price: 30,
            priceCurrency: "USD",
            availability: "https://schema.org/InStock",
          },
        ]),
      ]),
      "nyc",
      query,
      3600,
    );

    expect(candidates.map(c => [c.title, c.priceCents])).toEqual([
      ["Paid Luma Night", 2500],
      ["Free Luma Morning", 0],
      ["Tiered Luma Social", 1250],
      ["String Price Luma Talk", 1999],
      ["Sold Out Tier Luma Social", 3000],
    ]);
  });

  test("non-USD, missing-currency, malformed, and absent offers stay unknown", () => {
    const candidates = parseLumaPublicCityHtml(
      page([
        event("Euro Luma Night", "https://lu.ma/euro-night", { price: 25, priceCurrency: "EUR" }),
        event("Currencyless Luma Night", "https://lu.ma/currencyless-night", { price: 25 }),
        event("Negative Luma Night", "https://lu.ma/negative-night", { price: -5, priceCurrency: "USD" }),
        event("Malformed Luma Night", "https://lu.ma/malformed-night", { price: "abc", priceCurrency: "USD" }),
        event("Unpriced Luma Night", "https://lu.ma/unpriced-night"),
      ]),
      "nyc",
      query,
      3600,
    );

    expect(candidates.map(c => c.priceCents)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test("Eventbrite candidates carry a USD offer when one is present", () => {
    const candidates = parseEventbriteCityJsonLd(
      page([
        event("Paid Eventbrite Night", "https://www.eventbrite.com/e/paid-night-1", {
          "@type": "Offer",
          price: "18.25",
          priceCurrency: "USD",
        }),
      ]),
      "nyc",
      query,
      3600,
    );

    expect(candidates[0]?.priceCents).toBe(1825);
  });

  test("the member budget cap filters a priced Luma event and keeps the free one", async () => {
    const parsed = parseLumaPublicCityHtml(
      page([
        event("Paid Chess Night", "https://lu.ma/paid-chess-night", { price: 25, priceCurrency: "USD" }),
        event("Free Chess Morning", "https://lu.ma/free-chess-morning", { price: 0, priceCurrency: "USD" }),
      ]),
      "nyc",
      query,
      3600,
    );
    const luma = new LumaEventsProvider();
    const provider: ExternalRecProvider = {
      id: "luma",
      supportedDomains: ["friendship"],
      supportedKinds: ["ExtPublicEvent"],
      allowsMinors: false,
      pacing: luma.pacing,
      isConfigured: () => true,
      fetchCandidates: async () => ({ ok: true, provider: "luma", status: 200, candidates: parsed }),
    };
    const composite = new CompositeExternalRecProvider({
      clock: new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0)),
      providers: [provider],
      allowLiveNetwork: true,
    });

    const result = await composite.query({
      appId: "friendship",
      city: "nyc",
      domain: "friendship",
      kind: "ExtPublicEvent",
      memberAge: 29,
      candidateTags: [],
      maxBudgetCents: 2000,
      limit: 5,
    });

    expect(result.ok).toBe(true);
    expect(result.items.map(item => item.title)).toEqual(["Free Chess Morning"]);
  });
});
