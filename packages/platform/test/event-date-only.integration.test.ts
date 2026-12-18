import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import { EventbriteEventsProvider } from "../src/external-recs/events.ts";

test("a public event with only a date leaves fresh and cached recommendations at local midnight", async () => {
  const capture = JSON.parse(readFileSync(
    new URL("../../../packages/mock-services/emulators/captures/eventbrite/web-nyc.json", import.meta.url), "utf8",
  )) as { response: { body: string } };
  const query = {
    appId: "friendship", city: "nyc", domain: "friendship", kind: "ExtPublicEvent",
    memberAge: 28, candidateTags: [], limit: 20,
  } as const;
  const scenarios = [
    {
      event: "https://www.eventbrite.com/e/rock-n-roll-bingo-alligator-lounge-tickets-1977599857409",
      future: "https://www.eventbrite.com/e/riichi-mahjong-learn-and-play-tickets-1986451699507",
      beforeStart: "2026-12-09T00:59:59Z",
      midnight: "2026-12-09T05:00:00Z",
    },
    {
      event: "https://www.eventbrite.com/e/winter-wonderland-free-giveaway-tickets-2005148870248",
      future: "https://www.eventbrite.com/e/daniel-arsham-ways-of-seeing-tickets-2004787610711",
      beforeStart: "2026-12-12T15:59:59Z",
      midnight: "2026-12-13T05:00:00Z",
    },
  ];
  for (const scenario of scenarios) {
    const clock = new SimClock(Date.parse(scenario.beforeStart));
    const provider = () => new CompositeExternalRecProvider({
      clock, providers: [new EventbriteEventsProvider()],
      fetchImpl: async () => new Response(capture.response.body),
      env: { EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1" },
    });
    const before = await provider().query(query);
    const eventBefore = before.items.find(item => item.url === scenario.event);
    expect(eventBefore).toBeDefined();
    expect(eventBefore?.startsAt).toBeUndefined();
    expect(before.items.map(item => item.url)).toContain(scenario.future);

    clock.advance(Date.parse(scenario.midnight) - 1_000 - clock.now());
    const cached = provider();
    await cached.query(query);
    clock.advance(1_000);
    const fromCache = await cached.query(query);
    const fromSource = await provider().query(query);
    expect([fromCache.cacheHit, fromSource.cacheHit]).toEqual([true, false]);
    const urls = [fromCache, fromSource].map(result => result.items.map(item => item.url));
    expect(urls.map(items => items.includes(scenario.event)), scenario.event).toEqual([false, false]);
    expect(urls.map(items => items.includes(scenario.future)), scenario.future).toEqual([true, true]);
  }
});
