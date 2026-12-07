import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import { EventbriteEventsProvider } from "../src/external-recs/events.ts";

test("a public event with only a date leaves fresh and cached recommendations at local midnight", async () => {
  const capture = JSON.parse(readFileSync(
    new URL("../../../emulators/captures/eventbrite/web-nyc.json", import.meta.url), "utf8",
  )) as { response: { body: string } };
  const bingo = "https://www.eventbrite.com/e/rock-n-roll-bingo-alligator-lounge-tickets-1977599857409";
  const mahjong = "https://www.eventbrite.com/e/riichi-mahjong-learn-and-play-tickets-1986451699507";
  const clock = new SimClock(Date.parse("2026-12-09T00:59:59Z"));
  const provider = () => new CompositeExternalRecProvider({
    clock, providers: [new EventbriteEventsProvider()],
    fetchImpl: async () => new Response(capture.response.body),
    env: { EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1" },
  });
  const query = {
    appId: "friends", city: "nyc", domain: "friendship", kind: "ExtPublicEvent",
    memberAge: 28, candidateTags: [], limit: 20,
  } as const;
  const cached = provider();
  const before = await cached.query(query);
  const bingoBefore = before.items.find(item => item.url === bingo);
  expect(bingoBefore).toBeDefined();
  expect(bingoBefore?.startsAt).toBeUndefined();
  expect(before.items.map(item => item.url)).toContain(mahjong);

  clock.advance(Date.parse("2026-12-09T05:00:00Z") - clock.now());
  const fromCache = await cached.query(query);
  const fromSource = await provider().query(query);
  expect([fromCache.cacheHit, fromSource.cacheHit]).toEqual([true, false]);
  const urls = [fromCache, fromSource].map(result => result.items.map(item => item.url));
  expect(urls.map(items => items.includes(bingo))).toEqual([false, false]);
  expect(urls.map(items => items.includes(mahjong))).toEqual([true, true]);
});
