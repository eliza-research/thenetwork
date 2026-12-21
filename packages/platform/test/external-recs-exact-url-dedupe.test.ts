import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import { LumaEventsProvider } from "../src/external-recs/events.ts";

test("the same Luma event from the owned calendar and public city page is recommended once", async () => {
  const clock = new SimClock(Date.UTC(2026, 10, 15, 14, 0, 0));
  const fetchImpl = async (input: unknown) => {
    const url = String(input);
    if (url.includes("/v1/calendars/events/list")) {
      return new Response(JSON.stringify({
        entries: [{
          event: {
            api_id: "evt-abc123",
            name: "Sunset Rooftop Social",
            description: " ",
            url: "sunset-rooftop",
            start_at: "2026-11-22T23:00:00Z",
            end_at: "2026-11-23T02:00:00Z",
            geo_address_info: {
              city: "New York",
              city_state: "New York, NY",
              full_address: "Rooftop Hall, New York, NY",
            },
          },
        }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    const events = [
      {
        "@type": "Event",
        name: "Sunset Rooftop Social",
        description: " ",
        url: "https://lu.ma/sunset-rooftop",
        startDate: "2026-11-22T23:00:00Z",
        endDate: "2026-11-23T02:00:00Z",
        location: { "@type": "Place", name: "Rooftop Hall" },
      },
      {
        "@type": "Event",
        name: "Winter Gallery Walk",
        description: "Guided walk through Chelsea galleries",
        url: "https://lu.ma/winter-gallery-walk",
        startDate: "2026-11-23T23:00:00Z",
        endDate: "2026-11-24T02:00:00Z",
        location: { "@type": "Place", name: "Chelsea Gallery" },
      },
    ];
    return new Response(
      `<html>${events.map((event) => `<script type="application/ld+json">${JSON.stringify(event)}</script>`).join("")}</html>`,
      { status: 200, headers: { "content-type": "text/html" } },
    );
  };
  const composite = new CompositeExternalRecProvider({
    clock,
    providers: [new LumaEventsProvider()],
    allowLiveNetwork: true,
    fetchImpl: fetchImpl as never,
    env: { LUMA_API_KEY: "test-key", LUMA_PUBLIC_CITY_DISCOVERY: "1" },
  });

  const res = await composite.query({
    appId: "friendship",
    city: "nyc",
    domain: "friendship",
    kind: "ExtPublicEvent",
    memberAge: 28,
    candidateTags: [],
    limit: 10,
  });

  expect(res.ok).toBe(true);
  expect(res.items.filter((item) => item.url === "https://lu.ma/sunset-rooftop")).toHaveLength(1);
  expect(res.items.map((item) => item.url).sort()).toEqual([
    "https://lu.ma/sunset-rooftop",
    "https://lu.ma/winter-gallery-walk",
  ]);
});
