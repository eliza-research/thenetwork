import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { seedCity } from "../../network/db/city-seed.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import {
  ALL_SEED_VENUES,
  DAY,
  HOUR,
  isVenueOpenAt,
  LAUNCH_CITIES,
  MINUTE,
  fromLocal,
  rankVenuesForMatch,
  seedVenuesForCity,
  timeZoneOf,
  type City,
  type MemberVenuePrefs,
  type VenueRankRequest,
  type VenueRecord,
} from "../../core/src/index.ts";
import { homeCityOf, parseHome, parseJoin } from "../src/accounts.ts";
import { APPS } from "../src/apps.ts";
import {
  applyVenueFeedbackPg,
  getCachedSearch,
  getVenue,
  getWorkIntro,
  listMeetupArrivals,
  listRejectedVenueIds,
  listVenues,
  listVisitedVenueIds,
  purgeExpiredVenueCache,
  putCachedSearch,
  readVenueOpenChecks,
  recordVenueOpenCheck,
  recordVenueRejection,
  recordVenueVisit,
  recordVenueProviderObservation,
  seedCuratedVenues,
  upsertMeetupArrival,
  upsertVenue,
  upsertVenues,
  upsertWorkIntro,
} from "../src/venue-store.ts";
import {
  CompositeVenueProvider,
  GooglePlacesProvider,
  SimulatedVenueProvider,
  YelpFusionProvider,
} from "../src/venue-provider.ts";
import { checkArgs, toolDefs } from "../../mcp/src/tools.ts";
import { defaultApps } from "../../mcp/src/apps.ts";
import * as meetupStore from "../../network/service/meetup-store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

const T = 120_000;
const urls: string[] = [];
afterAll(async () => { for (const u of urls) await dropDb(u); });

const WED_14_SF = fromLocal(2026, 11, 18, 14, "America/Los_Angeles");
const WED_14_CHI = fromLocal(2026, 11, 18, 14, "America/Chicago");
const SAT_15_SF = fromLocal(2026, 11, 21, 15, "America/Los_Angeles");

function adultPrefs(overrides: Partial<MemberVenuePrefs> = {}): MemberVenuePrefs {
  return {
    memberId: "m1",
    age: 29,
    drinksAlcohol: true,
    vegetarian: false,
    vegan: false,
    wheelchairNeeded: false,
    maxBudgetTier: 4,
    maxTravelMinutes: 45,
    visitedVenueIds: [],
    rejectedVenueIds: [],
    archetype: "foodie",
    ...overrides,
  };
}

describe("5-city platform & MCP validation (offline)", () => {
  test("platform homeCityOf, parseHome, parseJoin and MCP prepare_signup accept all 5 launch cities", () => {
    for (const c of LAUNCH_CITIES) {
      expect(homeCityOf(c)).toBe(c);
      expect(parseHome({ homeCity: c, neighborhood: "Central" })).toEqual({ homeCity: c, neighborhood: "Central" });
      const joined = parseJoin({
        firstName: "Ari",
        age: 28,
        homeCity: c,
        consent: { sms: true, version: APPS.friendship.consent.version },
      });
      expect(joined?.homeCity).toBe(c);
    }
    expect(homeCityOf("Los Angeles")).toBe("la");
    expect(homeCityOf("Chicago")).toBe("chicago");
    expect(homeCityOf("Miami")).toBe("miami");
    expect(homeCityOf("Seattle")).toBeUndefined();
    expect(homeCityOf("constructor")).toBeUndefined();
    expect(homeCityOf("__proto__")).toBeUndefined();
    expect(parseHome({ homeCity: "constructor" })).toBeUndefined();
    expect(parseHome({ homeCity: "chicago", neighborhood: "Miami" })).toBeUndefined();

    const apps = defaultApps();
    const friendshipDef = toolDefs(apps, "full", apps.friendship, apps.friendship).find(t => t.name === "prepare_signup")!;
    expect((friendshipDef.inputSchema as any).properties.homeCity.enum).toEqual([...LAUNCH_CITIES]);
    for (const c of LAUNCH_CITIES) {
      const ok = checkArgs("prepare_signup", { firstName: "Ari", homeCity: c }, ["friendship"], apps.friendship);
      expect(ok).toEqual({ ok: true, app: "friendship", draft: { firstName: "Ari", homeCity: c } });
    }
    const bad = checkArgs("prepare_signup", { firstName: "Ari", homeCity: "boston" }, ["friendship"], apps.friendship);
    expect(bad.ok).toBe(false);
  });

  test("YelpFusionProvider & GooglePlacesProvider never fire without keys and parse mock payloads cleanly", async () => {
    let calls = 0;
    const mockFetch = (async () => { calls += 1; return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;

    const nowMs = Date.UTC(2026, 10, 26, 16, 0, 0);
    const yelpOff = new YelpFusionProvider({ apiKey: "", env: {}, fetchImpl: mockFetch });
    const gOff = new GooglePlacesProvider({ apiKey: "", env: {}, fetchImpl: mockFetch });
    expect(yelpOff.isConfigured()).toBe(false);
    expect(gOff.isConfigured()).toBe(false);
    expect(await yelpOff.searchVenues({ city: "chicago", lat: 41.88, lng: -87.63 }, nowMs)).toEqual([]);
    expect((await yelpOff.verifyVenueOpen(ALL_SEED_VENUES[0]!, nowMs)).status).toBe("unknown");
    expect(await gOff.searchVenues({ city: "miami", lat: 25.77, lng: -80.19 }, nowMs)).toEqual([]);
    expect((await gOff.verifyVenueOpen(ALL_SEED_VENUES[0]!, nowMs)).status).toBe("unknown");
    expect(calls).toBe(0);

    let capturedFieldMask = "";
    const gFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      capturedFieldMask = headers.get("x-goog-fieldmask") ?? "";
      const u = String(url);
      if (u.includes("searchNearby")) {
        return new Response(JSON.stringify({
          places: [{
            id: "ChIJ-miami-test-1",
            displayName: { text: "Panther Coffee Wynwood" },
            formattedAddress: "2390 NW 2nd Ave, Miami, FL 33127",
            location: { latitude: 25.8001, longitude: -80.1991 },
            priceLevel: "PRICE_LEVEL_INEXPENSIVE",
            businessStatus: "OPERATIONAL",
            types: ["coffee_shop", "cafe"],
            rating: 4.6,
            servesVegetarianFood: true,
            accessibilityOptions: { wheelchairAccessibleEntrance: true },
            outdoorSeating: true,
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        businessStatus: "CLOSED_TEMPORARILY",
        currentOpeningHours: { openNow: false },
      }), { status: 200 });
    }) as unknown as typeof fetch;

    const gOn = new GooglePlacesProvider({ apiKey: "test-g-key", fetchImpl: gFetch });
    const found = await gOn.searchVenues({ city: "miami", neighborhood: "Wynwood", lat: 25.8, lng: -80.199 }, nowMs);
    expect(found).toHaveLength(1);
    expect(found[0]!.source).toBe("google_places");
    expect(found[0]!.geoExpiresAt).toBe(nowMs + 30 * DAY);

    const check = await gOn.verifyVenueOpen(found[0]!, nowMs);
    expect(capturedFieldMask).toBe("businessStatus,currentOpeningHours");
    expect(check.status).toBe("closed_temporary");

    const yFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/businesses/search")) {
        return new Response(JSON.stringify({
          businesses: [{
            id: "yelp-chi-1",
            name: "Sawada Coffee",
            coordinates: { latitude: 41.8836, longitude: -87.6486 },
            location: { display_address: ["112 N Green St", "Chicago, IL 60607"] },
            rating: 4.5,
            review_count: 850,
            price: "$$",
            is_closed: false,
            categories: [{ alias: "coffee", title: "Coffee & Tea" }],
          }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "yelp-chi-1", is_closed: true, rating: 4.5, review_count: 850 }), { status: 200 });
    }) as unknown as typeof fetch;

    const yOn = new YelpFusionProvider({ apiKey: "test-y-key", fetchImpl: yFetch });
    const yFound = await yOn.searchVenues({ city: "chicago", neighborhood: "West Loop / Fulton Market", lat: 41.886, lng: -87.651 }, nowMs);
    expect(yFound).toHaveLength(1);
    expect(yFound[0]!.priceTier).toBe(2);
    expect((await yOn.verifyVenueOpen(yFound[0]!, nowMs)).status).toBe("closed_permanent");
  });
});

describe.skipIf(!pgAvailable)("5-city venues, sufficiency cutoff, open checks, feedback & RLS (Postgres)", () => {
  let sql: SQL;

  beforeAll(async () => {
    const url = await migratedDb("venues5c");
    urls.push(url);
    sql = new SQL({ url, max: 4 });
  }, T);

  afterAll(async () => {
    await sql?.close();
  });

  test("the former Williamsburg café is unavailable after seeding and migration", async () => {
    const venueId = "nyc-devocion-williamsburg";
    const visitAt = fromLocal(2026, 12, 1, 13, "America/New_York");
    await seedCuratedVenues(sql);
    const former = await getVenue(sql, venueId);
    expect({
      status: former?.status,
      staticCandidate: seedVenuesForCity("nyc").some(venue => venue.id === venueId),
      storedCandidate: (await meetupStore.listActiveVenues(sql, "nyc")).some(venue => venue.id === venueId),
    }).toEqual({ status: "closed_permanent", staticCandidate: false, storedCandidate: false });
    expect(former).toMatchObject({ address: "69 Grand St, Brooklyn, NY 11249", hours: [], openEventEligible: false });

    await recordVenueVisit(sql, "friendship", {
      id: "former-williamsburg-cafe-visit", memberId: "williamsburg-cafe-member", venueId, visitedAt: visitAt,
    });
    await sql`
      update platform.venues set status = 'active', open_event_eligible = true,
        hours = '[{"weekday":1,"openMin":480,"closeMin":1140}]'::jsonb
      where id = ${venueId}
    `;
    const before = await meetupStore.venueCatalogSnapshot(sql, "nyc", [venueId]);
    expect(before.get(venueId)?.status).toBe("active");
    const migration = await readFile(new URL("../../db/migrations/0113_retire_former_williamsburg_cafe.sql", import.meta.url), "utf8");
    await sql.begin(tx => tx.unsafe(migration));
    const after = await meetupStore.venueCatalogSnapshot(sql, "nyc", [venueId]);
    expect(after.get(venueId)).toBeNull();
    expect(after.get("nyc-threes-brewing")).toEqual(before.get("nyc-threes-brewing"));
    expect(await listVisitedVenueIds(sql, "friendship", ["williamsburg-cafe-member"])).toEqual([venueId]);
    const retired = await sql`select status, address, hours, open_event_eligible, updated_at from platform.venues where id = ${venueId}`;
    expect(retired).toMatchObject([{ status: "closed_permanent", address: former?.address, hours: [], open_event_eligible: false }]);
    await sql.begin(tx => tx.unsafe(migration));
    expect(await sql`select status, address, hours, open_event_eligible, updated_at from platform.venues where id = ${venueId}`).toEqual(retired);
  });

  test("5 cities & 20 networks seeded; all curated venues seed cleanly and idempotently", async () => {
    const cities = (await sql`select id from platform.cities order by id`).map((r: any) => r.id);
    expect(cities).toEqual(["chicago", "la", "miami", "nyc", "sf"]);

    const networks = await sql`select id from platform.networks order by id`;
    expect(networks).toHaveLength(20);

    const expectedTotal = ALL_SEED_VENUES.length;
    expect(expectedTotal).toBeGreaterThanOrEqual(75);

    const first = await seedCuratedVenues(sql);
    expect(first.seeded).toBe(expectedTotal);
    const second = await seedCuratedVenues(sql);
    expect(second.seeded).toBe(expectedTotal);

    const all = await listVenues(sql);
    expect(all).toHaveLength(expectedTotal);
    const closedIds = ["la-citizens-public-market", "chi-timeout-market"];
    for (const id of closedIds) {
      expect.soft(await getVenue(sql, id)).toMatchObject({ status: "closed_permanent", hours: [], openEventEligible: false });
    }
    const frenchMarket = await getVenue(sql, "chi-french-market");
    expect(frenchMarket).toBeDefined();
    if (!frenchMarket) throw new Error("Missing Chicago French Market");
    for (const [day, open] of [[21, true], [22, false]] as const) {
      expect.soft(isVenueOpenAt(frenchMarket, "America/Chicago", fromLocal(2026, 11, day, 13, "America/Chicago"), 60).open).toBe(open);
    }
    const sundaySlot = { weekday: 6, openMin: 540, closeMin: 1020 };
    const migratedIds = sql.array([...closedIds, frenchMarket.id], "TEXT");
    await sql`update platform.venues set hours = hours || ${JSON.stringify([sundaySlot])}::jsonb where id = 'chi-french-market'`;
    await sql`update platform.venues set status = 'active', open_event_eligible = true, hours = ${JSON.stringify([sundaySlot])}::jsonb where id = any(${sql.array(closedIds, "TEXT")})`;
    const migration = await readFile(new URL("../../db/migrations/0108_curated_venue_availability.sql", import.meta.url), "utf8");
    const readAvailability = () => sql`select id, status, hours, open_event_eligible, updated_at from platform.venues where id = any(${migratedIds}) order by id`;
    await sql.begin(tx => tx.unsafe(migration));
    const persisted = await readAvailability();
    expect(persisted).toHaveLength(3);
    for (const row of persisted) {
      if (row.id === frenchMarket.id) expect(row.hours).toEqual(frenchMarket.hours);
      else expect(row).toMatchObject({ status: "closed_permanent", hours: [], open_event_eligible: false });
    }
    await sql.begin(tx => tx.unsafe(migration));
    expect(await readAvailability()).toEqual(persisted);
    for (const c of LAUNCH_CITIES) {
      const expectedPerCity = ALL_SEED_VENUES.filter(v => v.city === c).length;
      const perCity = await listVenues(sql, { city: c });
      expect(perCity).toHaveLength(expectedPerCity);
      expect(perCity.length).toBeGreaterThanOrEqual(15);
    }

    // Full 12-column 0098 + safetyScore/transitScore round-trip on curated venues.
    const ferry = await getVenue(sql, "sf-ferry-building");
    expect(ferry?.allAges).toBe(true);
    expect(ferry?.isAlcoholCentric).toBe(false);
    expect(ferry?.ageMin).toBe(0);
    expect(ferry?.halalFriendly).toBe(false);
    expect(ferry?.glutenFreeFriendly).toBe(true);
    expect(ferry?.severeAllergenSafe).toBe(false);
    expect(ferry?.isSmokeFree).toBe(true);
    expect(ferry?.openEventEligible).toBe(true);
    expect(ferry?.safetyScore).toBe(10);
    expect(ferry?.transitScore).toBe(5);
    expect(ferry?.cuisineTags).toEqual(["artisan", "california", "seafood", "bakery", "coffee"]);

    // 21+ bar persists all_ages=false and is_alcohol_centric=true in DB.
    const elixir = await getVenue(sql, "sf-elixir-mission");
    expect(elixir?.ageMin).toBe(21);
    expect(elixir?.allAges).toBe(false);
    expect(elixir?.isAlcoholCentric).toBe(true);
    const [elixirDb] = await sql`
      select all_ages, is_alcohol_centric, age_min, safety_score, transit_score
      from platform.venues where id = 'sf-elixir-mission'
    `;
    expect(elixirDb.all_ages).toBe(false);
    expect(elixirDb.is_alcohol_centric).toBe(true);
    expect(Number(elixirDb.age_min)).toBe(21);
    expect(Number(elixirDb.safety_score)).toBe(elixir?.safetyScore);
    expect(Number(elixirDb.transit_score)).toBe(elixir?.transitScore);

    // Batched upsertVenues round-trips all 12 capability columns + coalesces undefined ageMin -> 0.
    const customVenue: VenueRecord = {
      ...ALL_SEED_VENUES.find(v => v.id === "sf-sightglass-soma")!,
      id: "sf-roundtrip-12col",
      name: "Roundtrip 12-Col Test Venue",
      ageMin: undefined,
      allAges: true,
      isBarOnly: false,
      isAlcoholCentric: false,
      halalFriendly: true,
      kosherFriendly: true,
      glutenFreeFriendly: true,
      severeAllergenSafe: true,
      isSmokeFree: false,
      openEventEligible: true,
      safetyScore: 7,
      transitScore: 3,
      hobbies: ["chess", "board_games"],
      cuisineTags: ["deli", "bakery"],
    };
    const [savedCustom] = await upsertVenues(sql, [customVenue]);
    expect(savedCustom?.ageMin).toBe(0);
    const reloadedCustom = await getVenue(sql, "sf-roundtrip-12col");
    expect(reloadedCustom).toMatchObject({
      ageMin: 0,
      allAges: true,
      isAlcoholCentric: false,
      halalFriendly: true,
      kosherFriendly: true,
      glutenFreeFriendly: true,
      severeAllergenSafe: true,
      isSmokeFree: false,
      openEventEligible: true,
      safetyScore: 7,
      transitScore: 3,
      hobbies: ["chess", "board_games"],
      cuisineTags: ["deli", "bakery"],
    });
    await sql`delete from platform.venues where id = 'sf-roundtrip-12col'`;
  }, T);

  test("curated multi-vendor markets do not qualify for a severe-allergy request", async () => {
    const markets = [
      ["sf", "sf-ferry-building"],
      ["nyc", "nyc-moynihan-food-hall"],
      ["la", "la-grand-central-market"],
      ["la", "la-original-farmers-market"],
      ["miami", "mia-1800-lucky"],
    ] as const;
    await seedCuratedVenues(sql);
    const marketsWithAllergy = async () => {
      const eligibleMarketIds: string[] = [];
      for (const [city, id] of markets) {
        const at = fromLocal(2026, 11, 18, 13, timeZoneOf(city));
        const catalog = await meetupStore.listActiveVenues(sql, city);
        const request: VenueRankRequest = {
          city, memberAreas: [], members: [adultPrefs({ maxBudgetTier: 4 })],
          startMs: at, mode: "solo", app: "friendship",
        };
        expect(rankVenuesForMatch(catalog, request, at).some(pick => pick.venue.id === id), id).toBe(true);
        const restricted = { ...request, members: [adultPrefs({ maxBudgetTier: 4, severeAllergen: true })] };
        if (rankVenuesForMatch(catalog, restricted, at).some(pick => pick.venue.id === id)) {
          eligibleMarketIds.push(id);
        }
      }
      return eligibleMarketIds;
    };
    expect(await marketsWithAllergy()).toEqual([]);

    const ids = sql.array(markets.map(([, id]) => id), "TEXT");
    await sql`update platform.venues set severe_allergen_safe = true where id = any(${ids})`;
    const migration = await readFile(new URL("../../db/migrations/0111_curated_food_hall_attributes.sql", import.meta.url), "utf8");
    await sql.begin(tx => tx.unsafe(migration));
    expect(await marketsWithAllergy()).toEqual([]);
    const readState = () => sql`select id, severe_allergen_safe, updated_at from platform.venues where id = any(${ids}) order by id`;
    const migrated = await readState();
    expect(migrated).toHaveLength(markets.length);
    expect(migrated.every(row => row.severe_allergen_safe === false)).toBe(true);
    await sql.begin(tx => tx.unsafe(migration));
    expect(await readState()).toEqual(migrated);
  }, T);

  test("generic food hall listings without a verified kitchen refuse a halal request", async () => {
    const markets = [["sf", "sf-ferry-building"], ["la", "la-grand-central-market"], ["miami", "mia-1800-lucky"]] as const;
    await seedCuratedVenues(sql);
    const qualifyingMarkets = async () => {
      const eligible: string[] = [];
      for (const [city, id] of markets) {
        const at = fromLocal(2026, 11, 19, 13, timeZoneOf(city));
        const catalog = await meetupStore.listActiveVenues(sql, city);
        const request: VenueRankRequest = {
          city, memberAreas: [], members: [adultPrefs()], startMs: at, mode: "solo", app: "friendship",
        };
        expect(rankVenuesForMatch(catalog, request, at).some(result => result.venue.id === id), id).toBe(true);
        const filtered = { ...request, members: [adultPrefs({ halal: true })] };
        if (rankVenuesForMatch(catalog, filtered, at).some(result => result.venue.id === id)) eligible.push(id);
      }
      return eligible;
    };
    expect(await qualifyingMarkets()).toEqual([]);
    const ids = sql.array(markets.map(([, id]) => id), "TEXT");
    await sql`update platform.venues set halal_friendly = true where id = any(${ids})`;
    expect(await qualifyingMarkets()).toEqual(markets.map(([, id]) => id));
    const migration = await readFile(new URL("../../db/migrations/0111_curated_food_hall_attributes.sql", import.meta.url), "utf8");
    const readState = () => sql`select id, halal_friendly, updated_at from platform.venues where id = any(${ids}) order by id`;
    await sql.begin(tx => tx.unsafe(migration));
    expect(await qualifyingMarkets()).toEqual([]);
    const migrated = await readState();
    expect(migrated).toHaveLength(markets.length);
    expect(migrated.every(row => row.halal_friendly === false)).toBe(true);
    await sql.begin(tx => tx.unsafe(migration));
    expect(await readState()).toEqual(migrated);
  }, T);

  test("the curated Wynwood food hall ranks for daytime groups and refuses night music", async () => {
    const venueId = "mia-1800-lucky";
    const members = ["a", "b", "c"].map(memberId => adultPrefs({ memberId }));
    await seedCuratedVenues(sql);
    const qualifies = async (hour: number) => {
      const at = fromLocal(2026, 11, 19, hour, timeZoneOf("miami"));
      const catalog = await meetupStore.listActiveVenues(sql, "miami");
      return rankVenuesForMatch(catalog, { city: "miami", memberAreas: [], members, startMs: at, mode: "group", app: "friendship" }, at)
        .some(result => result.venue.id === venueId);
    };
    expect(await qualifies(13)).toBe(true);
    expect(await qualifies(21)).toBe(false);

    await sql`update platform.venues set live_music_at_night = false where id = ${venueId}`;
    expect(await qualifies(21)).toBe(true);
    const migration = await readFile(new URL("../../db/migrations/0111_curated_food_hall_attributes.sql", import.meta.url), "utf8");
    const readState = () => sql`select live_music_at_night, updated_at from platform.venues where id = ${venueId}`;
    await sql.begin(tx => tx.unsafe(migration));
    expect(await qualifies(13)).toBe(true);
    expect(await qualifies(21)).toBe(false);
    const migrated = await readState();
    expect(migrated).toMatchObject([{ live_music_at_night: true }]);
    await sql.begin(tx => tx.unsafe(migration));
    expect(await readState()).toEqual(migrated);
  }, T);

  test("serving catalog honors red lines in each launch city", async () => {
    await seedCuratedVenues(sql);
    const redLines = [
      { prefs: { halal: true }, allows: (v: VenueRecord) => v.halalFriendly === true },
      { prefs: { kosher: true }, allows: (v: VenueRecord) => v.kosherFriendly === true },
      { prefs: { glutenFree: true }, allows: (v: VenueRecord) => v.glutenFreeFriendly === true },
      { prefs: { severeAllergen: true }, allows: (v: VenueRecord) => v.severeAllergenSafe === true },
      { prefs: { wheelchairNeeded: true }, allows: (v: VenueRecord) => v.wheelchairAccessible },
      { prefs: { smokeFree: true }, allows: (v: VenueRecord) => v.isSmokeFree === true },
      { prefs: { lowNoiseRequired: true }, allows: (v: VenueRecord) => v.noiseLevel === "quiet" || v.noiseLevel === "conversational" },
      { prefs: { maxBudgetTier: 1 }, allows: (v: VenueRecord) => v.priceTier <= 1 },
      { prefs: { strictSober: true }, allows: (v: VenueRecord) => !v.isAlcoholCentric && !v.isBarOnly },
      { prefs: { drinksAlcohol: false }, allows: (v: VenueRecord) => !v.isBarOnly && v.alcoholOptional },
    ] satisfies readonly { prefs: Partial<MemberVenuePrefs>; allows: (venue: VenueRecord) => boolean }[];
    const hobby = "pokemon_tcg";
    const catalogs = await Promise.all(LAUNCH_CITIES.map(async city => ({ city, curated: await meetupStore.listActiveVenues(sql, city) })));
    expect(catalogs.map(({ city }) => city).sort()).toEqual(["chicago", "la", "miami", "nyc", "sf"]);
    expect(catalogs.reduce((count, { curated }) => count + curated.length, 0)).toBeGreaterThanOrEqual(75);

    for (const { city, curated } of catalogs) {
      expect(curated.every(v => v.city === city && v.source === "curated" && v.public && v.status === "active"), city).toBe(true);
      const at = (hour: number) => fromLocal(2026, 11, 18, hour, timeZoneOf(city));
      const members = (prefs: Partial<MemberVenuePrefs> = {}, count = 2) =>
        Array.from({ length: count }, (_, i) => adultPrefs({ memberId: `m${i}`, ...prefs }));
      const pair = (prefs: Partial<MemberVenuePrefs>) => [adultPrefs({ memberId: "a" }), adultPrefs({ memberId: "b", ...prefs })];
      const rank = (input: Partial<VenueRankRequest> = {}, venues = curated) => rankVenuesForMatch(venues, {
        city, memberAreas: [], members: members(), startMs: at(13), mode: "group", app: "friendship", ...input,
      }, at(13)).map(result => result.venue);
      const openExample = rank()[0];
      if (!openExample) throw new Error(`No serving venue at 13:00 in ${city}`);
      const controlId = `${city}-venue-audit-control`;
      await upsertVenue(sql, {
        ...openExample, id: controlId, allAges: false, isAlcoholCentric: true, alcoholOptional: false, wheelchairAccessible: false,
        isSmokeFree: false, halalFriendly: false, kosherFriendly: false, glutenFreeFriendly: false,
        severeAllergenSafe: false, priceTier: 4, noiseLevel: "lively",
      });
      try {
        const venueInputs = await meetupStore.listActiveVenues(sql, city);
        expect(rank({}, venueInputs).some(v => v.id === controlId), city).toBe(true);
        for (const { prefs, allows } of redLines) {
          const eligible = rank({ members: pair(prefs) }, venueInputs);
          const label = `${city} ${Object.keys(prefs)[0]}`;
          expect(eligible.length, label).toBeGreaterThan(0);
          expect(eligible.every(allows), label).toBe(true);
          expect(eligible.some(v => v.id === controlId), label).toBe(false);
        }
        expect(rank({ startMs: at(20) }).length, city).toBeGreaterThan(0);
        expect(rank({ members: pair({ daytimeOnly: true }), startMs: at(20) }), city).toEqual([]);
        expect(rank({ members: pair({ daytimeOnly: true }) }).length, city).toBeGreaterThan(0);

        const teen = { age: 16, drinksAlcohol: false };
        expect(rank({ members: members(teen) }), city).toEqual([]);
        for (const size of [2, 3, 4, 5, 6]) {
          const eligible = rank({ members: members(teen, size), teenFriendAllowed: true });
          expect(eligible.length, `${city} teen group ${size}`).toBeGreaterThan(0);
          expect(eligible.every(v => v.allAges === true && !v.isAlcoholCentric), city).toBe(true);
        }
        const seven = { hasReservation: true, teenFriendAllowed: true };
        expect(rank({ ...seven, members: members({}, 7) }).length, city).toBeGreaterThan(0);
        expect(rank({ ...seven, members: members(teen, 7) }), city).toEqual([]);

        const professional = rank({ app: "career", mode: "professional" }, venueInputs);
        expect(professional.length, city).toBeGreaterThan(0);
        expect(professional.every(v => !v.isAlcoholCentric && !v.isBarOnly && v.alcoholOptional && v.isSmokeFree
          && (v.noiseLevel === "quiet" || v.noiseLevel === "conversational")), city).toBe(true);
        expect(rank({ app: "career", mode: "professional", startMs: at(20) }), city).toEqual([]);

        const hobbyRequest = { members: members({ hobbies: [hobby] }), targetHobbies: [hobby] };
        expect(rank(hobbyRequest)[0]?.hobbies, city).toContain(hobby);
        const date = rank({ ...hobbyRequest, app: "love", mode: "love" })[0];
        expect(date, city).toBeDefined();
        expect(date?.hobbies ?? [], city).not.toContain(hobby);
      } finally {
        await sql`delete from platform.venues where id = ${controlId}`;
      }
    }
  }, T);

  test("ranked NYC tearooms use the operators' opening hours (spec/venueSelection.md)", async () => {
    await seedCuratedVenues(sql);
    const venues = await meetupStore.listActiveVenues(sql, "nyc");
    const members = [adultPrefs({ memberId: "tea-a" }), adultPrefs({ memberId: "tea-b" })];
    const times = [
      { id: "nyc-te-company-wv", at: "2026-12-07T14:00:00-05:00", ranked: false },
      { id: "nyc-te-company-wv", at: "2026-12-10T18:15:00-05:00", ranked: false },
      { id: "nyc-te-company-wv", at: "2026-12-10T15:00:00-05:00", ranked: true },
      { id: "nyc-te-company-wv", at: "2026-12-12T11:15:00-05:00", ranked: true },
      { id: "nyc-cha-an-ev", at: "2026-12-08T14:00:00-05:00", ranked: false },
      { id: "nyc-cha-an-ev", at: "2026-12-10T15:00:00-05:00", ranked: true },
    ];
    for (const { id, at, ranked } of times) {
      const startMs = Date.parse(at);
      const request = { city: "nyc", members, memberAreas: [], startMs, mode: "love", app: "love" } satisfies VenueRankRequest;
      const candidates = rankVenuesForMatch(venues, request, startMs - HOUR);
      expect.soft(candidates.some(candidate => candidate.venue.id === id), `${id} at ${at}`).toBe(ranked);
    }
  }, T);

  test("sufficiency cutoff: >= 10 local matches makes ZERO external calls; < 10 discovers, caches & grows local catalog", async () => {
    await seedCuratedVenues(sql);
    const nowMs = WED_14_SF;
    await sql`update platform.venues set verified_open_at = ${new Date(nowMs)} where city = 'sf'`;

    const extraLocal: VenueRecord[] = [1, 2, 3, 4, 5].map(i => ({
      ...ALL_SEED_VENUES.find(v => v.id === "sf-sightglass-soma")!,
      id: `sf-extra-local-${i}`,
      name: `Local SF Cafe ${i}`,
      neighborhood: "Hayes Valley",
      lastVerifiedAt: nowMs,
      hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 7 * 60, closeMin: 22 * 60 })),
    }));
    for (const v of extraLocal) await upsertVenue(sql, v);

    const discoveredChi: VenueRecord[] = [1, 2, 3].map(i => ({
      id: `sim-chi-budget-${i}`,
      name: `Budget Loop Coffee ${i}`,
      city: "chicago" as City,
      neighborhood: "The Loop",
      address: `${100 + i} S State St, Chicago, IL 60603`,
      lat: 41.8805,
      lng: -87.6278,
      category: "coffee_shop",
      public: true,
      status: "active",
      priceTier: 1,
      ageMin: 0,
      isBarOnly: false,
      alcoholOptional: true,
      servesVegetarian: true,
      servesVegan: true,
      wheelchairAccessible: true,
      separateChecks: true,
      walkInGroupCapacity: 8,
      reservationRequired: false,
      noiseLevel: "conversational",
      liveMusicAtNight: false,
      indoor: true,
      outdoor: false,
      weatherSensitive: false,
      arrivalLandmark: `By the front counter of Budget Loop Coffee ${i}`,
      hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 7 * 60, closeMin: 21 * 60 })),
      yelpRating: 4.7,
      externalPlaceId: `sim-ext-chi-${i}`,
      source: "google_places",
      lastVerifiedAt: WED_14_CHI,
      closureReports: 0,
      safetyScore: 9,
      transitScore: 5,
      personaPriors: { default: { alpha: 9, beta: 2 }, budget: { alpha: 10, beta: 1 } },
    }));

    const simProvider = new SimulatedVenueProvider({ discoveredByCity: { chicago: discoveredChi } });
    const composite = new CompositeVenueProvider({ pool: sql, providers: [simProvider], now: () => nowMs });

    const sfRequest: VenueRankRequest = {
      city: "sf",
      memberAreas: ["Hayes Valley", "Mission District"],
      members: [adultPrefs({ memberId: "u1" }), adultPrefs({ memberId: "u2" })],
      startMs: WED_14_SF,
      mode: "love",
    };
    const sfRes = await composite.findAndRankVenues(sfRequest, nowMs);
    expect(sfRes.localQualifiedBeforeFetch).toBeGreaterThanOrEqual(10);
    expect(sfRes.fetchedExternal).toBe(false);
    expect(sfRes.externalSearchCalls).toBe(0);
    expect(simProvider.searchCalls).toBe(0);

    const chiRequest: VenueRankRequest = {
      city: "chicago",
      memberAreas: ["The Loop", "West Loop / Fulton Market"],
      members: [
        adultPrefs({ memberId: "c1", maxBudgetTier: 1, archetype: "budget" }),
        adultPrefs({ memberId: "c2", maxBudgetTier: 1, archetype: "budget" }),
      ],
      startMs: WED_14_CHI,
      mode: "love",
    };
    const chiRes1 = await composite.findAndRankVenues(chiRequest, WED_14_CHI);
    expect(chiRes1.localQualifiedBeforeFetch).toBeLessThan(10);
    expect(chiRes1.fetchedExternal).toBe(true);
    expect(chiRes1.cacheHit).toBe(false);
    expect(chiRes1.externalSearchCalls).toBe(1);
    expect(chiRes1.discoveredCount).toBe(3);
    expect(simProvider.searchCalls).toBe(1);

    const persisted = await getVenue(sql, "sim-chi-budget-1");
    expect(persisted?.name).toBe("Budget Loop Coffee 1");
    expect(persisted?.geoExpiresAt).toBe(WED_14_CHI + 30 * DAY);

    const cacheRow = await getCachedSearch(sql, "venues:chicago:love:1:the loop,west loop / fulton market", WED_14_CHI + HOUR);
    expect(cacheRow?.resultCount).toBe(3);

    const chiRes2 = await composite.findAndRankVenues(chiRequest, WED_14_CHI + HOUR);
    expect(chiRes2.cacheHit).toBe(true);
    expect(chiRes2.externalSearchCalls).toBe(0);
    expect(simProvider.searchCalls).toBe(1);
  }, T);

  test("pre-recommendation open verification: stale closed venue is quarantined immediately and falls back to next open venue", async () => {
    await seedCuratedVenues(sql);
    const nowMs = SAT_15_SF;
    await sql`update platform.venues set verified_open_at = ${new Date(nowMs - 10 * HOUR)}, status = 'active', closure_reports = 0 where city = 'sf'`;

    const sfRequest: VenueRankRequest = {
      city: "sf",
      memberAreas: ["Hayes Valley", "SoMa / Yerba Buena"],
      members: [adultPrefs({ memberId: "d1" }), adultPrefs({ memberId: "d2" })],
      startMs: SAT_15_SF,
      mode: "love",
    };
    const beforeVenues = await listVenues(sql, { city: "sf", status: "active" });
    const beforeRanked = rankVenuesForMatch(beforeVenues, sfRequest, nowMs);
    expect(beforeRanked.length).toBeGreaterThanOrEqual(2);
    const topId = beforeRanked[0]!.venue.id;
    const secondId = beforeRanked[1]!.venue.id;

    const simProvider = new SimulatedVenueProvider({
      closedStatuses: { [topId]: "closed_permanent" },
    });
    const composite = new CompositeVenueProvider({ pool: sql, providers: [simProvider], now: () => nowMs });

    const rec = await composite.pickVerifiedPrimaryAndBackup(sfRequest, { appId: "love", nowMs });
    expect(rec.quarantinedIds).toContain(topId);
    expect(rec.primary?.venue.id).toBe(secondId);
    expect(rec.backup).toBeDefined();
    expect(rec.externalVerifyCalls).toBeGreaterThanOrEqual(2);

    const quarantined = await getVenue(sql, topId);
    expect(quarantined?.status).toBe("closed_permanent");

    simProvider.resetCounters();
    const rec2 = await composite.pickVerifiedPrimaryAndBackup(sfRequest, { appId: "love", nowMs: nowMs + HOUR });
    expect(rec2.primary?.venue.id).toBe(secondId);
    expect(rec2.quarantinedIds).toEqual([]);
    expect(simProvider.verifyCalls).toBe(0);
  }, T);

  test("venue open checks expire after six hours on local weekends and observed holidays", async () => {
    const anchor = ALL_SEED_VENUES.find(venue => venue.id === "sf-sightglass-soma");
    if (!anchor) throw new Error("Missing San Francisco venue fixture");
    const nowCases: readonly {
      date: readonly [number, number, number];
      shortWindow: boolean;
      hour?: number;
      override?: boolean;
    }[] = [
      { date: [2026, 11, 19], shortWindow: false },
      { date: [2026, 11, 26], shortWindow: true },
      { date: [2026, 11, 28], shortWindow: true },
      { date: [2026, 11, 27], hour: 18, shortWindow: false },
      { date: [2026, 11, 19], override: true, shortWindow: true },
      { date: [2026, 11, 26], override: false, shortWindow: false },
      { date: [2026, 7, 3], shortWindow: true },
      { date: [2027, 7, 5], shortWindow: true },
      { date: [2027, 12, 31], shortWindow: true },
    ];
    const hours = [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 7 * 60, closeMin: 22 * 60 }));
    for (const { date, shortWindow, hour = 14, override } of nowCases) {
      const nowMs = fromLocal(...date, hour, "America/Los_Angeles");
      const lastVerifiedAt = nowMs - 8 * HOUR;
      const id = `fixture-venue-window-${date.join("-")}`;
      const request: VenueRankRequest = {
        city: "sf", members: [adultPrefs()], memberAreas: [], startMs: nowMs, mode: "solo", isWeekendOrHoliday: override,
      };
      const provider = new SimulatedVenueProvider({});
      const composite = new CompositeVenueProvider({ pool: sql, providers: [provider] });

      try {
        const venue = await upsertVenue(sql, { ...anchor, id, googlePlaceId: id, hours, lastVerifiedAt });
        await recordVenueOpenCheck(sql, venue, request, lastVerifiedAt, lastVerifiedAt + 24 * HOUR);
        const fromFuture = await readVenueOpenChecks(sql, [venue], request, lastVerifiedAt - 1);
        const atSixHours = await readVenueOpenChecks(sql, [venue], request, lastVerifiedAt + 6 * HOUR);
        const earlier = await readVenueOpenChecks(sql, [venue], request, lastVerifiedAt + 6 * HOUR - 1);
        const recommendation = rankVenuesForMatch([venue], request, nowMs)[0];
        const check = await composite.verifyVenueOpenBeforeRecommend(venue, { startMs: request.startMs, nowMs, isWeekendOrHoliday: override });
        expect.soft({
          fromFuture: fromFuture.has(id),
          earlier: earlier.has(id),
          atSixHours: atSixHours.has(id),
          needsLiveCheck: recommendation?.needsOpenCheck,
          providerCalls: check.providerCallsMade,
        }, `${date.join("-")} at ${hour}, override ${override}`).toEqual({
          fromFuture: false,
          earlier: true,
          atSixHours: !shortWindow,
          needsLiveCheck: shortWindow,
          providerCalls: shortWindow ? 1 : 0,
        });
      } finally {
        await sql`delete from platform.venue_api_cache where cache_key like ${`venue-open:%${id}%`}`;
        await sql`delete from platform.venues where id = ${id}`;
      }
    }
  }, T);

  test("provider freshness uses the venue city at the same instant and preserves weekdays outside the launch calendar", async () => {
    const anchor = ALL_SEED_VENUES.find(venue => venue.id === "sf-sightglass-soma");
    if (!anchor) throw new Error("Missing San Francisco venue fixture");
    const startMs = Date.UTC(2026, 10, 26, 6);
    const nowMs = startMs - MINUTE;
    for (const [city, expectedCalls] of [["sf", 0], ["nyc", 1], ["london", 0]] as const) {
      const venue = { ...anchor, city, lastVerifiedAt: nowMs - 8 * HOUR };
      const provider = new SimulatedVenueProvider({ closedStatuses: { [venue.id]: "unknown" } });
      const composite = new CompositeVenueProvider({ pool: sql, providers: [provider] });
      const checked = await composite.verifyVenueOpenBeforeRecommend(venue, { startMs, nowMs });
      expect(checked.providerCallsMade, city).toBe(expectedCalls);
    }
  }, T);

  test("maxVerifyCalls cap (default 5) and unknown-status cooldown bound external verification calls", async () => {
    await seedCuratedVenues(sql);
    const nowMs = SAT_15_SF;
    await sql`update platform.venues set verified_open_at = ${new Date(nowMs - 10 * HOUR)}, status = 'active', closure_reports = 0 where city = 'sf'`;

    const sfRequest: VenueRankRequest = {
      city: "sf",
      memberAreas: ["Hayes Valley", "SoMa / Yerba Buena"],
      members: [adultPrefs({ memberId: "cap1" }), adultPrefs({ memberId: "cap2" })],
      startMs: SAT_15_SF,
      mode: "love",
    };
    const sfActive = await listVenues(sql, { city: "sf", status: "active" });
    const ranked = rankVenuesForMatch(sfActive, sfRequest, nowMs);
    expect(ranked.length).toBeGreaterThanOrEqual(7);

    // Mark first 7 candidates as closed_permanent; default maxVerifyCalls=5 must cap verify calls at 5.
    const closedStatuses: Record<string, "closed_permanent"> = {};
    for (const c of ranked.slice(0, 7)) closedStatuses[c.venue.id] = "closed_permanent";
    const cappedProvider = new SimulatedVenueProvider({ closedStatuses });
    const cappedComposite = new CompositeVenueProvider({ pool: sql, providers: [cappedProvider], now: () => nowMs });

    const cappedRec = await cappedComposite.pickVerifiedPrimaryAndBackup(sfRequest, { appId: "love", nowMs });
    expect(cappedProvider.verifyCalls).toBe(5);
    expect(cappedRec.externalVerifyCalls).toBe(5);
    expect(cappedRec.quarantinedIds).toHaveLength(5);
    expect(cappedRec.primary).toBeDefined();

    // Reset SF venues and verify short cooldown when provider returns "unknown".
    await sql`update platform.venues set verified_open_at = ${new Date(nowMs - 10 * HOUR)}, status = 'active', closure_reports = 0 where city = 'sf'`;
    const unknownStatuses: Record<string, "unknown"> = {};
    for (const c of ranked) unknownStatuses[c.venue.id] = "unknown";
    const unknownProvider = new SimulatedVenueProvider({ closedStatuses: unknownStatuses });
    const cooldownComposite = new CompositeVenueProvider({
      pool: sql,
      providers: [unknownProvider],
      unknownCooldownMs: 15 * MINUTE,
      now: () => nowMs,
    });

    const firstUnknown = await cooldownComposite.pickVerifiedPrimaryAndBackup(sfRequest, { appId: "love", nowMs });
    expect(firstUnknown.primary).toBeDefined();
    expect(firstUnknown.backup).toBeDefined();
    expect(unknownProvider.verifyCalls).toBe(2);

    // Within 15m cooldown: zero external verify calls for the same venues.
    unknownProvider.resetCounters();
    await cooldownComposite.pickVerifiedPrimaryAndBackup(sfRequest, { appId: "love", nowMs: nowMs + 5 * MINUTE });
    expect(unknownProvider.verifyCalls).toBe(0);

    // After 15m cooldown expires: retries verification.
    await cooldownComposite.pickVerifiedPrimaryAndBackup(sfRequest, { appId: "love", nowMs: nowMs + 20 * MINUTE });
    expect(unknownProvider.verifyCalls).toBe(2);
  }, T);

  test("a newer provider closure wins over a concurrent open observation and prevents resurrection", async () => {
    const anchor = ALL_SEED_VENUES.find(venue => venue.id === "sf-sightglass-soma")!;
    const observed = await upsertVenue(sql, { ...anchor, id: "provider-closure-race", googlePlaceId: "provider-closure-race", lastVerifiedAt: WED_14_SF });
    const openAt = WED_14_SF + DAY;
    try {
      const initial = await recordVenueProviderObservation(sql, observed, { status: "operational" }, "friendship", openAt);
      expect(initial).toMatchObject({ recorded: true, venue: { status: "active", lastVerifiedAt: openAt } });
      const closure = await recordVenueProviderObservation(sql, observed, { status: "closed_permanent" }, "friendship", openAt + 1);
      expect(closure).toMatchObject({ recorded: true, venue: { status: "closed_permanent" } });
      const delayed = await recordVenueProviderObservation(sql, observed, { status: "operational" }, "friendship", openAt);
      expect(delayed).toMatchObject({ recorded: false, venue: { status: "closed_permanent" } });
    } finally {
      await sql`delete from platform.venues where id='provider-closure-race'`;
    }
  }, T);

  test("a venue save and city reseed preserve permanent closures and temporary quarantine", async () => {
    await seedCuratedVenues(sql);
    const shippedClosed = (await getVenue(sql, "la-citizens-public-market"))!;
    expect(shippedClosed.status).toBe("closed_permanent");
    const reSaved = await meetupStore.upsertVenue(sql, { ...shippedClosed, status: "active", closureReports: 0 });
    expect(reSaved).toMatchObject({ status: "closed_permanent", closureReports: 0 });

    const targetId = "chi-wormhole-coffee";
    const held = await applyVenueFeedbackPg(sql, "friendship", targetId, [], {
      venueId: targetId, memberId: "m1", at: WED_14_CHI, outcome: "closed",
      reportedClosed: true, providerConfirmedStatus: "closed_temporary",
    }, WED_14_CHI);
    const quarantine = {
      status: "closed_temporary", closureReports: 1, lastVerifiedAt: WED_14_CHI, quarantinedUntil: WED_14_CHI + 30 * DAY,
    };
    expect(held).toMatchObject(quarantine);
    await seedCity(sql, "chicago");
    expect.soft(await getVenue(sql, targetId)).toMatchObject(quarantine);
    expect.soft((await meetupStore.venueCatalogSnapshot(sql, "chicago", [targetId])).get(targetId)).toBeNull();

    await meetupStore.updateVenueStatus(sql, targetId, "closed_permanent", "gone for good");
    await seedCity(sql, "chicago");
    expect(await getVenue(sql, targetId)).toMatchObject({ status: "closed_permanent", closureReports: 1, closureReporters: ["m1"] });
    expect((await meetupStore.listActiveVenues(sql, "chicago")).some(venue => venue.id === targetId)).toBe(false);

    const restored = await meetupStore.updateVenueStatus(sql, targetId, "active", "re-verified open");
    expect(restored?.venue).toMatchObject({ status: "active", closureReports: 1, closureReporters: ["m1"] });
    expect(restored?.venue.quarantinedUntil).toBeUndefined();
    expect((await meetupStore.listActiveVenues(sql, "chicago")).some(venue => venue.id === targetId)).toBe(true);
  }, T);

  test("status updates resync the closure count to known reporters and visit reports count each member once", async () => {
    await seedCuratedVenues(sql);
    const targetId = "chi-wormhole-coffee";
    await sql`update platform.venues set status = 'suspect_closed', closure_reports = 3, closure_reporters = '[]'::jsonb where id = ${targetId}`;
    const reopened = await meetupStore.updateVenueStatus(sql, targetId, "active", "re-verified open");
    expect(reopened?.venue).toMatchObject({ status: "active", closureReports: 0, closureReporters: [] });

    await meetupStore.recordVenueVisit(sql, "friendship", targetId, "m1", null, WED_14_CHI, { closedReport: true });
    await meetupStore.recordVenueVisit(sql, "friendship", targetId, "m1", null, WED_14_CHI + MINUTE, { closedReport: true });
    expect(await getVenue(sql, targetId)).toMatchObject({ closureReports: 1, closureReporters: ["m1"] });
    await meetupStore.recordVenueVisit(sql, "friendship", targetId, "m2", null, WED_14_CHI + 2 * MINUTE, { closedReport: true });
    const afterSecond = await getVenue(sql, targetId);
    expect(afterSecond?.closureReports).toBe(2);
    expect([...(afterSecond?.closureReporters ?? [])].sort()).toEqual(["m1", "m2"]);
  }, T);

  test("a venue check stores no provider payload and respects current venue status, slot, and expiry", async () => {
    const anchor = ALL_SEED_VENUES.find(venue => venue.id === "sf-sightglass-soma")!;
    const venue = { ...anchor, id: "provider-check-retention", googlePlaceId: "fixture-place", lastVerifiedAt: WED_14_SF };
    const request: VenueRankRequest = { city: "sf", members: [adultPrefs()], memberAreas: [], startMs: WED_14_SF, mode: "solo" };
    const expiresAt = WED_14_SF + HOUR;
    const rows = () => sql`select payload, jsonb_typeof(payload) as kind from platform.venue_api_cache
      where cache_key like 'venue-open:%provider-check-retention%'`;
    try {
      await upsertVenue(sql, venue);
      await recordVenueOpenCheck(sql, venue, request, WED_14_SF, expiresAt);
      expect(await rows()).toEqual([{ payload: [], kind: "array" }]);
      expect(await readVenueOpenChecks(sql, [venue], request, expiresAt - 1)).toEqual(new Set([venue.id]));
      expect(await readVenueOpenChecks(sql, [{ ...venue, googlePlaceId: "different-place" }], request, WED_14_SF)).toEqual(new Set());
      expect(await readVenueOpenChecks(sql, [venue], { ...request, startMs: request.startMs + MINUTE }, WED_14_SF)).toEqual(new Set());
      expect(await readVenueOpenChecks(sql, [venue], { ...request, mode: "group" }, WED_14_SF)).toEqual(new Set());
      expect(await readVenueOpenChecks(sql, [venue], request, expiresAt)).toEqual(new Set());
      await sql`update platform.venues set status='closed_temporary' where id=${venue.id}`;
      expect(await readVenueOpenChecks(sql, [venue], request, WED_14_SF)).toEqual(new Set());
      await purgeExpiredVenueCache(sql, expiresAt);
      expect(await rows()).toEqual([]);
    } finally {
      await sql`delete from platform.venue_api_cache where cache_key like 'venue-open:%provider-check-retention%'`;
      await sql`delete from platform.venues where id=${venue.id}`;
    }
  }, T);

  test("Google current hours qualify a matching weekday only within the returned local week", async () => {
    const seed = ALL_SEED_VENUES.find(venue => venue.id === "sf-sightglass-soma");
    if (!seed) throw new Error("Missing San Francisco venue fixture");
    const nowMs = fromLocal(2026, 11, 26, 10, "America/Los_Angeles");
    const venue = { ...seed, id: "provider-dated-hours", googlePlaceId: "fixture-dated-place", lastVerifiedAt: nowMs - DAY };
    const request: VenueRankRequest = {
      city: "sf", members: [adultPrefs()], memberAreas: [], startMs: nowMs + 2 * HOUR, mode: "solo",
    };
    const outside = { ...request, startMs: nowMs + 7 * DAY + 2 * HOUR };
    const calls: string[] = [];
    const provider = new GooglePlacesProvider({
      env: {}, apiKey: "fixture-places-key",
      fetchImpl: async requestUrl => {
        calls.push(String(requestUrl));
        return Response.json({
          businessStatus: "OPERATIONAL",
          currentOpeningHours: {
            periods: [{
              open: { date: { year: 2026, month: 11, day: 26 }, day: 4, hour: 8, minute: 0 },
              close: { date: { year: 2026, month: 11, day: 26 }, day: 4, hour: 18, minute: 0 },
            }],
          },
        });
      },
    });
    const composite = new CompositeVenueProvider({ pool: sql, providers: [provider], now: () => nowMs });
    try {
      await upsertVenue(sql, venue);
      const otherVenueIds = (await listVenues(sql, { city: "sf" })).filter(row => row.id !== venue.id).map(row => row.id);
      const run = (input: VenueRankRequest) => composite.pickVerifiedPrimaryAndBackup({
        ...input, members: [adultPrefs({ visitedVenueIds: otherVenueIds })],
      }, { requireFresh: true, maxVerifyCalls: 1 });

      const covered = await run(request);
      expect(covered.primary?.venue.id).toBe(venue.id);
      const checkedVenue = covered.primary?.venue;
      if (!checkedVenue) throw new Error("Expected the current local week to be verified");
      expect(await readVenueOpenChecks(sql, [checkedVenue], request, nowMs)).toEqual(new Set([venue.id]));
      await putCachedSearch(sql, {
        cacheKey: `venue-open:${JSON.stringify([venue.id, venue.googlePlaceId, null, checkedVenue.lastVerifiedAt, Math.floor(outside.startMs / MINUTE), outside.mode, false])}`,
        provider: "venue_open_check", city: "sf", payload: [], resultCount: 1, fetchedAt: nowMs, expiresAt: nowMs + DAY,
      });
      expect.soft(await readVenueOpenChecks(sql, [checkedVenue], outside, nowMs)).toEqual(new Set());

      const uncovered = await run(outside);
      expect.soft(uncovered.primary).toBeUndefined();
      const stored = await getVenue(sql, venue.id);
      expect(stored).toBeDefined();
      expect.soft(await readVenueOpenChecks(sql, [stored!], outside, nowMs)).toEqual(new Set());
      expect(calls).toHaveLength(2);
    } finally {
      await sql`delete from platform.venue_api_cache where cache_key like 'venue-open:%provider-dated-hours%'`;
      await sql`delete from platform.venues where id = ${venue.id}`;
    }
  }, T);

  test("live venue search stores provider IDs without adding provider text or coordinates to the catalog", async () => {
    const cacheKey = "venues:miami:solo:0:any";
    const provider = new GooglePlacesProvider({ env: {}, apiKey: "fixture-places-key", fetchImpl: async () => Response.json({ places: [{
      id: "search-only-cafe", displayName: { text: "Provider-only cafe" }, formattedAddress: "Provider-only address",
      businessStatus: "OPERATIONAL", location: { latitude: 25.8001, longitude: -80.1991 }, types: ["cafe"],
    }] }) });
    const composite = new CompositeVenueProvider({ pool: sql, providers: [provider], now: () => WED_14_SF });
    const request: VenueRankRequest = { city: "miami", members: [adultPrefs({ maxBudgetTier: 0, severeAllergen: true })],
      memberAreas: [], startMs: WED_14_SF, mode: "solo" };
    try {
      expect(await composite.findAndRankVenues(request)).toMatchObject({ externalSearchCalls: 1, discoveredCount: 1, candidates: [] });
      expect(await getCachedSearch(sql, cacheKey, WED_14_SF)).toMatchObject({ payload: ["gplaces-search-only-cafe"] });
      expect(await getVenue(sql, "gplaces-search-only-cafe")).toBeUndefined();
    } finally {
      await sql`delete from platform.venue_api_cache where cache_key=${cacheKey}`;
    }
  }, T);

  test("user closure feedback quarantines immediately (SuspectClosed -> ClosedPermanent) and persona taste learning persists", async () => {
    await seedCuratedVenues(sql);
    const nowMs = WED_14_CHI;
    const targetId = "chi-timeout-market";
    await sql`update platform.venues set status = 'active', closure_reports = 0, closure_reporters = '[]'::jsonb, verified_open_at = ${new Date(nowMs)} where id = ${targetId}`;

    const after1 = await applyVenueFeedbackPg(
      sql,
      "friendship",
      targetId,
      ["foodie"],
      { venueId: targetId, memberId: "m1", at: nowMs, outcome: "closed", reportedClosed: true },
      nowMs,
    );
    expect(after1?.status).toBe("suspect_closed");
    expect(after1?.closureReports).toBe(1);
    expect(after1?.quarantinedUntil).toBe(nowMs + 7 * DAY);

    const activeChi = await listVenues(sql, { city: "chicago" });
    const rankedAfter1 = rankVenuesForMatch(activeChi, {
      city: "chicago",
      memberAreas: ["West Loop / Fulton Market"],
      members: [adultPrefs({ memberId: "m2" })],
      startMs: WED_14_CHI,
      mode: "love",
    }, nowMs);
    expect(rankedAfter1.some(c => c.venue.id === targetId)).toBe(false);

    const afterRepeat = await applyVenueFeedbackPg(
      sql,
      "friendship",
      targetId,
      ["foodie"],
      { venueId: targetId, memberId: "m1", at: nowMs + HOUR / 2, outcome: "closed", reportedClosed: true },
      nowMs + HOUR / 2,
    );
    expect(afterRepeat?.status).toBe("suspect_closed");
    expect(afterRepeat?.closureReports).toBe(1);

    const after2 = await applyVenueFeedbackPg(
      sql,
      "friendship",
      targetId,
      ["foodie"],
      { venueId: targetId, memberId: "m2", at: nowMs + HOUR, outcome: "closed", reportedClosed: true },
      nowMs + HOUR,
    );
    expect(after2?.status).toBe("closed_permanent");
    expect(after2?.closureReports).toBe(2);

    const learnId = "chi-wormhole-coffee";
    const beforeLearn = (await getVenue(sql, learnId))!;
    const prevCreativeAlpha = beforeLearn.personaPriors.creative?.alpha ?? beforeLearn.personaPriors.default?.alpha ?? 4;
    const afterGreat = await applyVenueFeedbackPg(
      sql,
      "love",
      learnId,
      ["creative"],
      { venueId: learnId, memberId: "m3", at: nowMs, outcome: "great", reportedClosed: false },
      nowMs,
    );
    expect(afterGreat?.personaPriors.creative?.alpha).toBe(prevCreativeAlpha + 2);
    const [statsRow] = await sql`select overall_likes, overall_dislikes, persona_stats from platform.venues where id = ${learnId}`;
    const personaStats = typeof statsRow.persona_stats === "string" ? JSON.parse(statsRow.persona_stats) : statsRow.persona_stats;
    expect(Number(statsRow.overall_likes)).toBeGreaterThanOrEqual(1);
    expect(personaStats.creative.alpha).toBe(prevCreativeAlpha + 2);
  }, T);

  test("hard exclusions: non-drinker bar exclusion, visited & rejected exclusion, and price ceiling ($ vs $$$$)", async () => {
    await seedCuratedVenues(sql);
    const nowMs = WED_14_SF;
    await sql`update platform.venues set status = 'active', closure_reports = 0, verified_open_at = ${new Date(nowMs)} where city = 'sf'`;

    const sfVenues = await listVenues(sql, { city: "sf", status: "active" });

    const drinkerRanked = rankVenuesForMatch(sfVenues, {
      city: "sf",
      memberAreas: ["Mission District"],
      members: [adultPrefs({ memberId: "d1", drinksAlcohol: true }), adultPrefs({ memberId: "d2", drinksAlcohol: true })],
      startMs: fromLocal(2026, 11, 18, 17, "America/Los_Angeles"),
      mode: "love",
    }, nowMs);
    expect(drinkerRanked.some(c => c.venue.id === "sf-elixir-mission")).toBe(true);

    const nonDrinkerRanked = rankVenuesForMatch(sfVenues, {
      city: "sf",
      memberAreas: ["Mission District"],
      members: [adultPrefs({ memberId: "d1", drinksAlcohol: true }), adultPrefs({ memberId: "d2", drinksAlcohol: false })],
      startMs: fromLocal(2026, 11, 18, 17, "America/Los_Angeles"),
      mode: "love",
    }, nowMs);
    expect(nonDrinkerRanked.some(c => c.venue.id === "sf-elixir-mission")).toBe(false);

    await recordVenueVisit(sql, "love", { memberId: "m-vis", venueId: "sf-ferry-building", visitedAt: nowMs - DAY, sentiment: "great" });
    await recordVenueRejection(sql, "love", { memberId: "m-rej", venueId: "sf-sightglass-soma", reason: "too far", rejectedAt: nowMs - DAY });

    const visited = await listVisitedVenueIds(sql, "love", ["m-vis", "m-rej"]);
    const rejected = await listRejectedVenueIds(sql, "love", ["m-vis", "m-rej"]);
    expect(visited).toEqual(["sf-ferry-building"]);
    expect(rejected).toEqual(["sf-sightglass-soma"]);

    const historyFiltered = rankVenuesForMatch(sfVenues, {
      city: "sf",
      memberAreas: ["SoMa / Yerba Buena"],
      members: [
        adultPrefs({ memberId: "m-vis", visitedVenueIds: visited, rejectedVenueIds: [] }),
        adultPrefs({ memberId: "m-rej", visitedVenueIds: [], rejectedVenueIds: rejected }),
      ],
      startMs: WED_14_SF,
      mode: "love",
    }, nowMs);
    expect(historyFiltered.some(c => c.venue.id === "sf-ferry-building")).toBe(false);
    expect(historyFiltered.some(c => c.venue.id === "sf-sightglass-soma")).toBe(false);

    const eveningSf = fromLocal(2026, 11, 18, 18, "America/Los_Angeles");
    const budget1 = rankVenuesForMatch(sfVenues, {
      city: "sf",
      memberAreas: ["SoMa / Yerba Buena"],
      members: [adultPrefs({ memberId: "b1", maxBudgetTier: 1 }), adultPrefs({ memberId: "b2", maxBudgetTier: 4 })],
      startMs: eveningSf,
      mode: "love",
    }, nowMs);
    expect(budget1.every(c => c.venue.priceTier <= 1)).toBe(true);
    expect(budget1.some(c => c.venue.id === "sf-view-lounge")).toBe(false);

    const budget4 = rankVenuesForMatch(sfVenues, {
      city: "sf",
      memberAreas: ["SoMa / Yerba Buena"],
      members: [adultPrefs({ memberId: "b1", maxBudgetTier: 4 }), adultPrefs({ memberId: "b2", maxBudgetTier: 4 })],
      startMs: eveningSf,
      mode: "love",
    }, nowMs);
    expect(budget4.some(c => c.venue.id === "sf-view-lounge")).toBe(true);
  }, T);

  test("RLS isolation across love, friends, and career on venue_visits, venue_rejections, meetup_arrivals, and work_intros", async () => {
    await seedCuratedVenues(sql);
    const nowMs = WED_14_SF;

    await recordVenueVisit(sql, "love", { id: "rls-visit-love", memberId: "s1", venueId: "nyc-devocion-williamsburg", visitedAt: nowMs });
    await recordVenueVisit(sql, "friendship", { id: "rls-visit-friendship", memberId: "f1", venueId: "nyc-domino-park", visitedAt: nowMs });

    await recordVenueRejection(sql, "love", { memberId: "s1", venueId: "nyc-veselka-ev", reason: "crowded", rejectedAt: nowMs });
    await recordVenueRejection(sql, "friendship", { memberId: "f1", venueId: "nyc-eataly-flatiron", reason: "loud", rejectedAt: nowMs });

    await upsertMeetupArrival(sql, "love", {
      id: "arr-love-1", opportunityId: "opp-love-1", memberId: "s1", state: "en_route", etaMins: 7, safeCue: "green jacket", updatedAt: nowMs,
    });
    await upsertMeetupArrival(sql, "friendship", {
      id: "arr-friendship-1", opportunityId: "opp-friendship-1", memberId: "f1", state: "arrived", safeCue: "by the archway", backupVenueId: "nyc-conwell-coffee", updatedAt: nowMs,
    });

    await upsertWorkIntro(sql, "career", {
      opportunityId: "opp-career-1",
      channel: "warm_email",
      introSentAt: nowMs,
      followupDueAt: nowMs + 3 * DAY,
      stage: "introduced",
      updatedAt: nowMs,
    });
    await upsertWorkIntro(sql, "ntwrk", {
      opportunityId: "opp-ntwrk-1",
      channel: "ScheduledVideo",
      slotConfirmedAt: nowMs,
      meetUrl: "https://meet.example.com/abc",
      stage: "scheduled",
      updatedAt: nowMs,
    });

    expect((await listMeetupArrivals(sql, "friendship", "opp-friendship-1")).map(a => a.id)).toEqual(["arr-friendship-1"]);
    expect(await listMeetupArrivals(sql, "love", "opp-friendship-1")).toEqual([]);
    expect((await getWorkIntro(sql, "career", "opp-career-1"))?.channel).toBe("warm_email");
    expect((await getWorkIntro(sql, "ntwrk", "opp-ntwrk-1"))?.channel).toBe("scheduled_video");
    expect(await getWorkIntro(sql, "love", "opp-career-1")).toBeUndefined();

    const asRole = (role: string, app: string | undefined, fn: (tx: SQL) => Promise<any>): Promise<any> =>
      sql.begin(async tx => {
        await tx.unsafe(`set local role ${role}`);
        if (app) await tx`select set_config('app.app_id', ${app}, true)`;
        return fn(tx);
      });

    expect((await asRole("network_service", "love", tx => tx`select id from network.venue_visits`)).map((r: any) => r.id)).toContain("rls-visit-love");
    expect((await asRole("network_service", "love", tx => tx`select id from network.venue_visits`)).map((r: any) => r.id)).not.toContain("rls-visit-friendship");
    expect((await asRole("network_service", "friendship", tx => tx`select venue_id from network.venue_rejections`)).map((r: any) => r.venue_id)).toEqual(["nyc-eataly-flatiron"]);
    expect((await asRole("network_service", "friendship", tx => tx`select id from network.meetup_arrivals`)).map((r: any) => r.id)).toEqual(["arr-friendship-1"]);
    expect((await asRole("network_service", "career", tx => tx`select opportunity_id from network.work_intros`)).map((r: any) => r.opportunity_id)).toEqual(["opp-career-1"]);
    expect((await asRole("network_service", "love", tx => tx`select opportunity_id from network.work_intros`))).toEqual([]);

    const crossWriteErr = await asRole("network_service", "love", tx =>
      tx`insert into network.work_intros (opportunity_id, app_id, channel) values ('opp-bad', 'career', 'warm_email')`,
    ).then(() => "ok", e => String(e.message));
    expect(crossWriteErr).toContain("row-level security");

    expect((await asRole("network_observatory_career", undefined, tx => tx`select opportunity_id from network.work_intros`)).map((r: any) => r.opportunity_id)).toEqual(["opp-career-1"]);
    expect((await asRole("network_observatory_love", undefined, tx => tx`select opportunity_id from network.work_intros`))).toEqual([]);
    expect((await asRole("network_observatory_friendship", undefined, tx => tx`select id from network.meetup_arrivals`)).map((r: any) => r.id)).toEqual(["arr-friendship-1"]);

    expect((await asRole("network_observatory_friendship", undefined, tx => tx`select count(*)::int as n from platform.venues`))[0].n).toBeGreaterThanOrEqual(60);
    const cacheReadErr = await asRole("network_observatory_friendship", undefined, tx => tx`select 1 from platform.venue_api_cache`).then(() => "ok", e => String(e.message));
    expect(cacheReadErr).toContain("permission denied");
  }, T);

  test("0100 meetup_arrivals enforces UNIQUE (app_id, opportunity_id, member_id) and state CHECK constraint", async () => {
    const nowMs = WED_14_SF;

    const first = await upsertMeetupArrival(sql, "friendship", {
      id: "arr-0100-first",
      opportunityId: "opp-0100-uniq",
      memberId: "m-0100",
      state: "en_route",
      etaMins: 10,
      safeCue: "blue coat",
      updatedAt: nowMs,
    });
    expect(first.state).toBe("en_route");

    // Upserting the same (app_id, opportunity_id, member_id) with a different id updates in place via ON CONFLICT.
    const second = await upsertMeetupArrival(sql, "friendship", {
      id: "arr-0100-second",
      opportunityId: "opp-0100-uniq",
      memberId: "m-0100",
      state: "venue_full",
      etaMins: 0,
      safeCue: "moving to backup",
      backupVenueId: "sf-ferry-building",
      updatedAt: nowMs + 5 * MINUTE,
    });
    expect(second.state).toBe("venue_full");
    expect(second.backupVenueId).toBe("sf-ferry-building");

    const listed = await listMeetupArrivals(sql, "friendship", "opp-0100-uniq");
    expect(listed).toHaveLength(1);
    expect(listed[0]!.state).toBe("venue_full");

    // Raw duplicate INSERT violating UNIQUE (app_id, opportunity_id, member_id) fails.
    const dupErr = await sql`
      insert into network.meetup_arrivals (id, app_id, opportunity_id, member_id, state, updated_at)
      values ('arr-0100-raw-dup', 'friendship', 'opp-0100-uniq', 'm-0100', 'arrived', ${new Date(nowMs)})
    `.then(() => "ok", e => String(e.message));
    expect(dupErr).not.toBe("ok");

    // Invalid state fails CHECK constraint from migration 0100.
    const badStateErr = await sql`
      insert into network.meetup_arrivals (id, app_id, opportunity_id, member_id, state, updated_at)
      values ('arr-0100-bad-state', 'friendship', 'opp-0100-bad', 'm-0100', 'teleporting', ${new Date(nowMs)})
    `.then(() => "ok", e => String(e.message));
    expect(badStateErr).not.toBe("ok");
  }, T);
});
