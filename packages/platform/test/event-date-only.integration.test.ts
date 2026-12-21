import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { CompositeExternalRecProvider } from "../src/external-recs/composite.ts";
import { EventbriteEventsProvider, LumaEventsProvider, PartifulMemberEventsProvider } from "../src/external-recs/events.ts";

test("a public event with only a date leaves fresh and cached recommendations at local midnight", async () => {
  const capture = JSON.parse(readFileSync(
    new URL(import.meta.resolve("@vibestack/thenetwork/captures/eventbrite/web-nyc.json")), "utf8",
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

const overnightQuery = {
  appId: "friendship", city: "nyc", domain: "friendship", kind: "ExtPublicEvent",
  memberAge: 28, candidateTags: [], limit: 5,
} as const;
const partifulUrl = "https://partiful.com/e/overnight2026";

test.each([
  ["Luma", "https://lu.ma/overnight-market", () => new LumaEventsProvider()],
  ["Eventbrite", "https://www.eventbrite.com/e/overnight-market-1234", () => new EventbriteEventsProvider()],
  ["Partiful", partifulUrl, () => new PartifulMemberEventsProvider({ submittedUrlsByCity: { nyc: [partifulUrl] } })],
] as const)("%s keeps an overnight date-only event through its timed end", async (_, url, makeProvider) => {
  const clock = new SimClock(Date.parse("2026-12-12T04:55:00Z"));
  const makeComposite = () => new CompositeExternalRecProvider({
    clock, providers: [makeProvider()],
    env: { LUMA_PUBLIC_CITY_DISCOVERY: "1", EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1" },
    fetchImpl: async () => new Response(`<script type="application/ld+json">${JSON.stringify({
      "@type": "Event", name: "Overnight craft market", url,
      startDate: "2026-12-11", endDate: "2026-12-12T01:00:00-05:00",
      location: { "@type": "Place", name: "Brooklyn Hall" },
    })}</script>`),
  });
  const cached = makeComposite();
  const before = await cached.query(overnightQuery);
  expect(before.items.map(item => item.title)).toEqual(["Overnight craft market"]);
  expect(before.items[0]?.startsAt).toBeUndefined();
  clock.advance(35 * 60_000);
  const results = [await cached.query(overnightQuery), await makeComposite().query(overnightQuery)];
  expect(results.map(result => result.cacheHit)).toEqual([true, false]);
  expect(results.map(result => result.items.map(item => item.title)))
    .toEqual([["Overnight craft market"], ["Overnight craft market"]]);
});

test.each([
  ["Luma", "https://lu.ma/future-market", () => new LumaEventsProvider()],
  ["Eventbrite", "https://www.eventbrite.com/e/future-market-1234", () => new EventbriteEventsProvider()],
  ["Partiful", partifulUrl, () => new PartifulMemberEventsProvider({ submittedUrlsByCity: { nyc: [partifulUrl] } })],
] as const)("%s floors a contradictory end at the start-day bound", async (_, url, makeProvider) => {
  for (const endDate of ["2026-12-09T18:00:00-05:00", "2026-12-09"]) {
    const clock = new SimClock(Date.parse("2026-12-10T17:00:00Z"));
    const makeComposite = () => new CompositeExternalRecProvider({
      clock, providers: [makeProvider()],
      env: { LUMA_PUBLIC_CITY_DISCOVERY: "1", EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1" },
      fetchImpl: async () => new Response(`<script type="application/ld+json">${JSON.stringify({
        "@type": "Event", name: "Future craft market", url,
        startDate: "2026-12-11", endDate,
        location: {
          "@type": "Place", name: "Brooklyn Hall",
          address: { "@type": "PostalAddress", addressLocality: "New York", addressRegion: "NY", addressCountry: "US" },
        },
      })}</script>`),
    });
    const cached = makeComposite();
    const before = await cached.query(overnightQuery);
    expect(before.items.map(item => item.title), endDate).toEqual(["Future craft market"]);
    expect(before.items[0]?.startsAt, endDate).toBeUndefined();
    expect(before.items[0]?.startsBefore, endDate).toBe(Date.parse("2026-12-12T05:00:00Z"));
    clock.advance(Date.parse("2026-12-12T04:59:59Z") - clock.now());
    const kept = [await cached.query(overnightQuery), await makeComposite().query(overnightQuery)];
    expect(kept.map(result => result.items.map(item => item.title)), endDate)
      .toEqual([["Future craft market"], ["Future craft market"]]);
    clock.advance(1_000);
    const dropped = [await cached.query(overnightQuery), await makeComposite().query(overnightQuery)];
    expect(dropped.map(result => result.cacheHit), endDate).toEqual([true, false]);
    expect(dropped.map(result => result.items.map(item => item.title)), endDate).toEqual([[], []]);
  }
});

test("structured Eventbrite timed end clamps the local-midnight bound in fresh and cached reads", async () => {
  const clock = new SimClock(Date.parse("2026-12-11T22:00:00Z"));
  const makeComposite = () => new CompositeExternalRecProvider({
    clock, providers: [new EventbriteEventsProvider()],
    env: { EVENTBRITE_PUBLIC_CITY_DISCOVERY: "1" },
    fetchImpl: async () => new Response(`<script type="application/ld+json">${JSON.stringify({
      "@type": "Event", name: "Evening craft market",
      url: "https://www.eventbrite.com/e/evening-market-1234",
      startDate: "2026-12-11", endDate: "2026-12-11T18:00:00-05:00",
      location: {
        "@type": "Place", name: "Brooklyn Hall",
        address: { "@type": "PostalAddress", addressLocality: "New York", addressRegion: "NY", addressCountry: "US" },
      },
    })}</script>`),
  });
  const cached = makeComposite();
  const before = await cached.query(overnightQuery);
  expect(before.items.map(item => item.title)).toEqual(["Evening craft market"]);
  expect(before.items[0]?.startsAt).toBeUndefined();
  for (const at of ["2026-12-11T22:59:59.999Z", "2026-12-11T23:00:00Z", "2026-12-12T00:00:00Z"]) {
    clock.advance(Date.parse(at) - clock.now());
    const results = [await cached.query(overnightQuery), await makeComposite().query(overnightQuery)];
    expect(results.map(result => result.cacheHit), at).toEqual([true, false]);
    const titles = results.map(result => result.items.map(item => item.title));
    expect(titles, at).toEqual(at.endsWith("59.999Z")
      ? [["Evening craft market"], ["Evening craft market"]]
      : [[], []]);
  }
});
