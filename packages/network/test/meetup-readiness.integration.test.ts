import { afterAll, describe, expect, test } from "vitest";
import { CITY_TZ, HOUR, SimClock, fromLocal, seedVenuesForCity } from "@thenetwork/core";
import { seedCity } from "../../../scripts/city-seed.ts";
import { migrate } from "../../db/migrate.ts";
import { listMeetupArrivals } from "../../platform/src/venue-store.ts";
import { dropDb, emptyDb, pgAvailable } from "../../platform/test/pg.ts";
import { serveService } from "../service/serve.ts";
import { NetworkService } from "../service/service.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

const cities = ["chicago", "la", "miami", "nyc", "sf"] as const;
const apps = ["friends", "ntwrk", "peon", "slop"] as const;
const meetupMigrations = [
  "0098_meetup_venues_external_matchmaking",
  "0099_five_cities_venues_followups",
  "0100_meetup_pass2_hardening",
  "0101_venues_and_arrivals_hardening",
  "0102_pass4_quality_safety_reliability",
];
const testTokens = { admin: "ext24-admin", safety: "ext24-safety" };

describe.skipIf(!pgAvailable)("meetup persistence and staff city readiness (PostgreSQL)", () => {
  let url = "";
  let service: NetworkService | undefined;
  let http: Awaited<ReturnType<typeof serveService>> | undefined;

  afterAll(async () => {
    http?.stop();
    try {
      await service?.close();
    } finally {
      if (url) await dropDb(url);
    }
  });

  test("persists meetup records across restart and reports five-city staff readiness", async () => {
    url = await emptyDb("meetup_readiness");
    const initial = await migrate(url, { lockTimeout: "5s" });
    expect(initial.applied).toEqual(expect.arrayContaining(meetupMigrations));
    const rerun = await migrate(url, { lockTimeout: "5s" });
    expect(rerun.applied).toEqual([]);
    expect(rerun.skipped).toEqual(expect.arrayContaining(meetupMigrations));

    const now = fromLocal(2026, 11, 18, 14, CITY_TZ.nyc);
    const makeService = (instance: string) => new NetworkService({
      url,
      instance,
      clock: new SimClock(now),
      tokens: `admin:${testTokens.admin},safety:${testTokens.safety}`,
      env: { PLATFORM_ENV: "dev" },
      network: { seed: 1, maxNewPerDay: 0 },
      networks: apps.map(app => ({ id: `${app}:nyc` })),
      log: () => {},
    });

    service = makeService("meetup-readiness-first");
    const store = service.meetup;
    const allAgesByCity = new Map<string, number>();
    for (const city of cities) {
      const seeded = await seedCity(store.sql, city);
      expect(seeded.venuesUpserted).toBe(seedVenuesForCity(city).length);
      allAgesByCity.set(city, seeded.allAgesVenues);
    }
    await service.start();

    const nycVenues = seedVenuesForCity("nyc");
    const eventVenue = nycVenues.find(venue => venue.category === "game_store" || venue.category === "board_game_cafe")!;
    const closedVenue = nycVenues.find(venue => !venue.allAges && venue.id !== eventVenue.id)!;
    const memberId = "ext24-member";
    const opportunityId = "ext24-opportunity";
    const eventId = "ext24-event";
    await store.recordVenueVisit("slop", eventVenue.id, memberId, opportunityId, now, { id: "ext24-visit" });
    await store.recordVenueRejection("slop", closedVenue.id, memberId, "closed", now);
    await store.upsertMeetupArrival("slop", {
      id: "ext24-arrival", opportunityId, memberId, state: "en_route", etaMins: 7, updatedAt: now,
    });
    await store.updateVenueStatus(closedVenue.id, "suspect_closed", "fixture closure");
    await store.updateMatchmakerPersonaStatus("nyc-f", "suspended", "fixture pause", "slop");
    await store.upsertExternalEvent({
      id: eventId, city: "nyc", appId: "friends", source: "host_native", platform: "luma",
      externalEventId: "ext24-fixture", title: "Local game table fixture", interest: "pokemon_tcg",
      description: "Bring a deck", venueId: eventVenue.id, startAt: now + 48 * HOUR, endAt: now + 50 * HOUR,
      confirmedNetworkAnchors: 1, confirmedNetworkTotal: 2, approvedExternalCap: 6,
      externalCrowdDisclosed: true, reviewApproved: false, status: "draft",
    });
    await store.reviewExternalEvent(eventId, true, "ext24-reviewer");
    expect(await store.publishExternalEvent(eventId, now)).toMatchObject({ ok: true });
    await service.close();

    service = makeService("meetup-readiness-restarted");
    await service.start();
    const restarted = service.meetup;
    const history = await restarted.listMemberVenueHistory("slop", [memberId]);
    expect(history.get(memberId)).toEqual({ visitedVenueIds: [eventVenue.id], rejectedVenueIds: [closedVenue.id] });
    expect(await listMeetupArrivals(restarted.sql, "slop", opportunityId)).toMatchObject([
      { id: "ext24-arrival", state: "en_route", etaMins: 7, memberId },
    ]);

    http = await serveService(service, {
      host: "127.0.0.1", port: 0, apiPort: 0, blooioWebhook: false, log: () => {},
    });
    const base = `http://127.0.0.1:${http.server.port}`;
    const staff = (path: string, token = testTokens.admin) =>
      fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });

    const venues = await staff("/venues?city=nyc&status=suspect_closed");
    expect(venues.status).toBe(200);
    expect(await venues.json()).toMatchObject({ venues: [{ id: closedVenue.id, status: "suspect_closed" }] });

    const events = await staff("/external-events?city=nyc&status=published");
    expect(events.status).toBe(200);
    expect(await events.json()).toMatchObject({ events: [{ id: eventId, status: "published", reviewApproved: true }] });

    const personas = await staff("/matchmakers?city=nyc&app=slop");
    expect(personas.status).toBe(200);
    expect(await personas.json()).toMatchObject({
      personas: [{ id: "nyc-f", status: "suspended" }, { id: "nyc-m", status: "active" }],
    });
    expect((await staff("/matchmakers?city=nyc&app=peon")).status).toBe(403);

    expect((await staff("/ops/cities", testTokens.safety)).status).toBe(403);
    const readiness = await staff("/ops/cities");
    expect(readiness.status).toBe(200);
    expect(await readiness.json()).toMatchObject({
      ok: true,
      cities: cities.map(city => ({
        city,
        launchStatus: city === "nyc" ? "active" : "waitlist",
        activeVenues: seedVenuesForCity(city).length - Number(city === "nyc"),
        allAgesVenues: allAgesByCity.get(city),
        activeMatchmakers: city === "nyc" ? 1 : 2,
        suspendedMatchmakers: city === "nyc" ? 1 : 0,
        publishedExternalEvents: city === "nyc" ? 1 : 0,
        activeNetworks: apps.map(app => `${app}:${city}`),
      })),
    });
  });
});
