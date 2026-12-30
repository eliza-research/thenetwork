import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  ALL_SEED_VENUES,
  DAY,
  FOURSQUARE_OS_LICENSE,
  HOUR,
  LAUNCH_CITIES,
  SimClock,
  attachVenueExternalMetadata,
  findNeighborhood,
  foursquareOsSeedCatalog,
  fromLocal,
  getCity,
  isVenueAllAges,
  readVenueExternalMetadata,
  type VenueRecord,
} from "../../core/src/index.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import {
  GOOGLE_PLACES_NEW_FIELD_MASK,
  GOOGLE_PLACES_NEW_SEARCH_FIELD_MASK,
  GooglePlacesNewVenueProvider,
  GooglePlacesProvider,
  YelpFusionProvider,
  YelpMcpVenueProvider,
  applyYelpTiebreakSignals,
  buildVenueReservationDeepLink,
  checkVenueLiveOpenStatus,
  parseGoogleHours,
  toPermanentPlaceIdRef,
} from "../src/venue-provider.ts";

describe("5-city Foursquare OS Places (Apache 2.0) curated backbone & metadata", () => {
  test("preserves existing ALL_SEED_VENUES (>=75) and CitySpec.externalSlugs while enriching all 5 launch cities", () => {
    expect(FOURSQUARE_OS_LICENSE).toBe("Apache-2.0");
    expect(ALL_SEED_VENUES.length).toBeGreaterThanOrEqual(75);

    const existingIds = new Set(ALL_SEED_VENUES.map(v => v.id));
    const allFsq = foursquareOsSeedCatalog();
    expect(allFsq.length).toBeGreaterThanOrEqual(20);

    for (const city of LAUNCH_CITIES) {
      const spec = getCity(city);
      expect(spec?.externalSlugs?.luma).toBeTruthy();
      expect(spec?.externalSlugs?.meetupLocation).toBeTruthy();

      const cityFsq = foursquareOsSeedCatalog(city);
      expect(cityFsq.length).toBeGreaterThanOrEqual(4);
      let allAgesCount = 0;

      for (const v of cityFsq) {
        expect(v.city).toBe(city);
        expect(v.public).toBe(true);
        expect(v.fsqPlaceId).toMatch(/^[a-f0-9]{24}$/);
        expect(existingIds.has(v.id)).toBe(false);
        expect(findNeighborhood(city, v.neighborhood)).toBeDefined();
        expect(v.hours.length).toBeGreaterThan(0);
        if (v.allAges) {
          allAgesCount += 1;
          expect(isVenueAllAges(v)).toBe(true);
          expect(v.isBarOnly).toBe(false);
          expect(v.isAlcoholCentric).toBe(false);
          expect(v.ageMin).toBe(0);
        } else {
          expect(isVenueAllAges(v)).toBe(false);
        }
      }
      expect(allAgesCount).toBeGreaterThanOrEqual(3);
    }

    expect(foursquareOsSeedCatalog("unknown-city")).toEqual([]);
  });

  test("readVenueExternalMetadata & attachVenueExternalMetadata round-trip structured IDs cleanly", () => {
    const base = ALL_SEED_VENUES[0]!;
    const enriched = attachVenueExternalMetadata(base, {
      fsqPlaceId: "5e1a4c2d9f8b7a001c3e9999",
      googlePlaceId: "ChIJ-test-place-1",
      resySlug: "ny/lilia",
      openTableSlug: "nopa-san-francisco",
    });
    expect(readVenueExternalMetadata(enriched)).toEqual({
      fsqPlaceId: "5e1a4c2d9f8b7a001c3e9999",
      googlePlaceId: "ChIJ-test-place-1",
      resySlug: "ny/lilia",
      openTableSlug: "nopa-san-francisco",
    });
    expect(base.fsqPlaceId).toBeUndefined();
  });
});

describe("GooglePlacesNewVenueProvider & offline Digital Twin HTTP server", () => {
  let twinServer: HttpServer;
  let twinBaseUrl = "";
  let lastMethod = "";
  let lastPath = "";
  let lastFieldMask = "";
  let statusByPlaceId: Record<string, { businessStatus: string; openNow: boolean; goodForChildren?: boolean; servesCocktails?: boolean }> = {};
  let yelpCalls = 0;

  beforeAll(async () => {
    twinServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async req => {
        const u = new URL(req.url);
        lastMethod = req.method;
        lastPath = u.pathname;
        lastFieldMask = req.headers.get("x-goog-fieldmask") ?? "";

        if (u.pathname === "/google/places/v1/places:searchNearby" && req.method === "POST") {
          return Response.json({
            places: [
              {
                id: "ChIJ-twin-kid-cafe",
                displayName: { text: "Twin Family Tea Room" },
                formattedAddress: "100 Fulton St, New York, NY 10038",
                location: { latitude: 40.7075, longitude: -74.0089 },
                priceLevel: "PRICE_LEVEL_INEXPENSIVE",
                businessStatus: "OPERATIONAL",
                currentOpeningHours: {
                  openNow: true,
                  periods: [{ open: { day: 3, hour: 8, minute: 0 }, close: { day: 3, hour: 19, minute: 0 } }],
                },
                types: ["cafe", "coffee_shop"],
                rating: 4.7,
                accessibilityOptions: { wheelchairAccessibleEntrance: true },
                goodForChildren: true,
                goodForGroups: true,
                servesVegetarianFood: true,
                servesBeer: false,
                servesWine: false,
                servesCocktails: false,
                reservable: false,
              },
              {
                id: "ChIJ-twin-cocktail-spot",
                displayName: { text: "Twin Speakeasy Bar" },
                formattedAddress: "200 Bowery, New York, NY 10012",
                location: { latitude: 40.7233, longitude: -74.003 },
                priceLevel: "PRICE_LEVEL_EXPENSIVE",
                businessStatus: "OPERATIONAL",
                currentOpeningHours: {
                  openNow: true,
                  periods: [{ open: { day: 3, hour: 17, minute: 0 }, close: { day: 3, hour: 23, minute: 0 } }],
                },
                types: ["restaurant"],
                rating: 4.5,
                accessibilityOptions: { wheelchairAccessibleEntrance: true },
                goodForChildren: false,
                goodForGroups: true,
                servesVegetarianFood: true,
                servesBeer: true,
                servesWine: true,
                servesCocktails: true,
                reservable: true,
              },
              {
                id: "ChIJ-twin-closed",
                displayName: { text: "Closed Permanently Spot" },
                formattedAddress: "50 Canal St, New York, NY 10013",
                location: { latitude: 40.715, longitude: -73.9843 },
                businessStatus: "CLOSED_PERMANENTLY",
                types: ["cafe"],
              },
            ],
          });
        }

        if (u.pathname === "/google/places/v1/places/redirect-trap") {
          return new Response(null, { status: 302, headers: { location: "https://example.invalid/ssrf" } });
        }

        if (u.pathname === "/google/places/v1/places/oversized-body") {
          return new Response(JSON.stringify({ id: "oversized", padding: "x".repeat(4096) }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        if (u.pathname.startsWith("/google/places/v1/places/") && req.method === "GET") {
          const placeId = decodeURIComponent(u.pathname.slice("/google/places/v1/places/".length));
          const cfg = statusByPlaceId[placeId] ?? { businessStatus: "OPERATIONAL", openNow: true, goodForChildren: true, servesCocktails: false };
          return Response.json({
            id: placeId,
            displayName: { text: `Twin Place ${placeId}` },
            businessStatus: cfg.businessStatus,
            currentOpeningHours: {
              openNow: cfg.openNow,
              periods: [{ open: { day: 3, hour: 9, minute: 0 }, close: { day: 3, hour: 21, minute: 0 } }],
            },
            accessibilityOptions: { wheelchairAccessibleEntrance: true },
            goodForChildren: cfg.goodForChildren ?? true,
            goodForGroups: true,
            servesVegetarianFood: true,
            servesBeer: false,
            servesWine: false,
            servesCocktails: cfg.servesCocktails ?? false,
            reservable: true,
          });
        }

        if (u.pathname === "/mcp/yelp" && req.method === "POST") {
          const body = (await req.json()) as { id?: number; method?: string; params?: { arguments?: { venueId?: string } } };
          if (body.method === "initialize") {
            return Response.json(
              {
                jsonrpc: "2.0",
                id: body.id ?? 1,
                result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "yelp-twin", version: "1.0" } },
              },
              { headers: { "mcp-session-id": "yelp-sess-1" } },
            );
          }
          if (body.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          yelpCalls += 1;
          const venueId = body.params?.arguments?.venueId ?? "";
          if (venueId === "bar-tighten") {
            return Response.json({
              jsonrpc: "2.0",
              id: body.id ?? 1,
              result: {
                structuredContent: {
                  noiseLevel: "loud",
                  alcoholCentric: true,
                  servesVegetarian: false,
                },
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id: body.id ?? 1,
            result: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  noiseLevel: "quiet",
                  servesVegetarian: true,
                  servesVegan: true,
                  halalFriendly: true,
                  glutenFreeFriendly: true,
                  goodForGroups: true,
                  rating: 4.7,
                  reviewCount: 412,
                }),
              }],
            },
          });
        }

        return new Response("not found", { status: 404 });
      },
    });
    twinBaseUrl = twinServer.url.origin;
  });

  afterAll(async () => {
    await twinServer?.stop(true);
  });

  test("never fires when unconfigured (no key and no mock base URL)", async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls += 1;
      return Response.json({});
    }) as unknown as typeof fetch;

    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const off = new GooglePlacesNewVenueProvider({ env: {}, fetchImpl: mockFetch });
    expect(off.isConfigured()).toBe(false);
    expect(await off.searchVenues({ city: "nyc", lat: 40.73, lng: -73.99 }, nowMs)).toEqual([]);
    const venue: VenueRecord = { ...ALL_SEED_VENUES[0]!, googlePlaceId: "ChIJ-none", lastVerifiedAt: 0 };
    const status = await checkVenueLiveOpenStatus(off, venue, { nowMs, forceCheck: true });
    expect(status.status).toBe("unknown");
    expect(status.checked).toBe(false);
    expect(calls).toBe(0);
  });

  test("routes to MOCK_SERVICES_URL/google/places, sends strict X-Goog-FieldMask, enforces minor safety & ToS place_id-only ref", async () => {
    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const clock = new SimClock(nowMs);
    const provider = new GooglePlacesNewVenueProvider({
      env: { PLATFORM_ENV: "dev", MOCK_SERVICES_URL: twinBaseUrl },
      clock,
    });
    expect(provider.isConfigured()).toBe(true);
    expect(provider.baseUrl).toBe(`${twinBaseUrl}/google/places/v1`);

    const found = await provider.searchVenues({ city: "nyc", lat: 40.72, lng: -74.0 }, nowMs);
    expect(lastMethod).toBe("POST");
    expect(lastPath).toBe("/google/places/v1/places:searchNearby");
    expect(lastFieldMask).toBe(GOOGLE_PLACES_NEW_SEARCH_FIELD_MASK);
    // Permanently closed venue excluded; 2 operational venues returned
    expect(found).toHaveLength(2);

    const kidCafe = found.find(v => v.googlePlaceId === "ChIJ-twin-kid-cafe")!;
    expect(kidCafe.allAges).toBe(true);
    expect(kidCafe.ageMin).toBe(0);
    expect(kidCafe.wheelchairAccessible).toBe(true);
    expect(kidCafe.servesVegetarian).toBe(true);
    expect(kidCafe.walkInGroupCapacity).toBe(10);
    expect(toPermanentPlaceIdRef(kidCafe)).toEqual({
      venueId: "gplaces-ChIJ-twin-kid-cafe",
      googlePlaceId: "ChIJ-twin-kid-cafe",
    });

    const cocktailSpot = found.find(v => v.googlePlaceId === "ChIJ-twin-cocktail-spot")!;
    expect(cocktailSpot.allAges).toBe(false);
    expect(cocktailSpot.ageMin).toBe(21);
    expect(cocktailSpot.isAlcoholCentric).toBe(true);
    expect(isVenueAllAges(cocktailSpot)).toBe(false);
  });

  test("checkVenueLiveOpenStatus honors needsPreRecommendOpenCheck freshness and flags closed venues for quarantine + backup pivot", async () => {
    const wednesday = fromLocal(2026, 11, 18, 14, "America/New_York");
    const clock = new SimClock(wednesday);
    const provider = new GooglePlacesNewVenueProvider({
      env: { PLATFORM_ENV: "dev", GOOGLE_PLACES_BASE_URL: `${twinBaseUrl}/google/places` },
      apiKey: "twin-test-key",
      clock,
    });

    // Fresh weekday venue (verified 2h ago < 72h weekday threshold): skipped without HTTP call
    const freshVenue: VenueRecord = {
      ...foursquareOsSeedCatalog("nyc")[0]!,
      googlePlaceId: "ChIJ-fresh-1",
      lastVerifiedAt: wednesday - 2 * HOUR,
    };
    lastPath = "";
    const freshCheck = await checkVenueLiveOpenStatus(provider, freshVenue, { startMs: wednesday + HOUR });
    expect(freshCheck.skippedFresh).toBe(true);
    expect(freshCheck.checked).toBe(false);
    expect(freshCheck.shouldQuarantine).toBe(false);
    expect(lastPath).toBe("");

    // Stale venue whose Google Places status flips to CLOSED_TEMPORARILY -> quarantine + backup pivot
    statusByPlaceId["ChIJ-closed-temp"] = {
      businessStatus: "CLOSED_TEMPORARILY",
      openNow: false,
      goodForChildren: true,
      servesCocktails: false,
    };
    const staleVenue: VenueRecord = {
      ...foursquareOsSeedCatalog("nyc")[0]!,
      googlePlaceId: "ChIJ-closed-temp",
      lastVerifiedAt: wednesday - 5 * DAY,
    };
    const closedCheck = await checkVenueLiveOpenStatus(provider, staleVenue, { startMs: wednesday + HOUR });
    expect(lastMethod).toBe("GET");
    expect(lastPath).toBe("/google/places/v1/places/ChIJ-closed-temp");
    expect(lastFieldMask).toBe(GOOGLE_PLACES_NEW_FIELD_MASK);
    expect(closedCheck.checked).toBe(true);
    expect(closedCheck.skippedFresh).toBe(false);
    expect(closedCheck.status).toBe("closed_temporary");
    expect(closedCheck.shouldQuarantine).toBe(true);
    expect(closedCheck.shouldPivotBackup).toBe(true);
    expect(closedCheck.attributes?.minorSafe).toBe(true);

    // Operational venue with servesCocktails: true -> minorSafe: false
    statusByPlaceId["ChIJ-cocktail-check"] = {
      businessStatus: "OPERATIONAL",
      openNow: true,
      goodForChildren: false,
      servesCocktails: true,
    };
    const barVenue: VenueRecord = {
      ...foursquareOsSeedCatalog("nyc")[3]!,
      googlePlaceId: "ChIJ-cocktail-check",
      lastVerifiedAt: 0,
    };
    const barCheck = await checkVenueLiveOpenStatus(provider, barVenue, { forceCheck: true });
    expect(barCheck.status).toBe("operational");
    expect(barCheck.shouldQuarantine).toBe(false);
    expect(barCheck.attributes?.minorSafe).toBe(false);
    expect(barCheck.attributes?.reservable).toBe(true);

    // Daytime check (>2h before an evening startMs) for an operational bar with openNow=false must NOT false-pivot when open at startMs.
    const wedMorning = fromLocal(2026, 11, 18, 10, "America/New_York");
    const wedEvening = fromLocal(2026, 11, 18, 19, "America/New_York");
    statusByPlaceId["ChIJ-evening-bar"] = {
      businessStatus: "OPERATIONAL",
      openNow: false,
      goodForChildren: false,
      servesCocktails: true,
    };
    const eveningBarVenue: VenueRecord = {
      ...foursquareOsSeedCatalog("nyc")[3]!,
      googlePlaceId: "ChIJ-evening-bar",
      lastVerifiedAt: 0,
    };
    const futureCheck = await checkVenueLiveOpenStatus(provider, eveningBarVenue, {
      nowMs: wedMorning,
      startMs: wedEvening,
      forceCheck: true,
    });
    expect(futureCheck.status).toBe("operational");
    expect(futureCheck.isOpenNow).toBe(false);
    expect(futureCheck.shouldQuarantine).toBe(false);
    expect(futureCheck.shouldPivotBackup).toBe(false);
  });

  test("refuses HTTP redirects (redirect: error) and oversized streaming responses", async () => {
    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const provider = new GooglePlacesNewVenueProvider({
      baseUrl: `${twinBaseUrl}/google/places`,
      apiKey: "twin-test-key",
      maxResponseBytes: 512,
    });

    const redirectVenue: VenueRecord = { ...ALL_SEED_VENUES[0]!, googlePlaceId: "redirect-trap", lastVerifiedAt: 0 };
    await expect(checkVenueLiveOpenStatus(provider, redirectVenue, { nowMs, forceCheck: true })).rejects.toThrow();

    const oversizedVenue: VenueRecord = { ...ALL_SEED_VENUES[0]!, googlePlaceId: "oversized-body", lastVerifiedAt: 0 };
    const oversizedResult = await checkVenueLiveOpenStatus(provider, oversizedVenue, { nowMs, forceCheck: true });
    expect(oversizedResult.status).toBe("unknown");
  });

  test("YelpMcpVenueProvider is disabled by default and enforces <= 24h Clock-based cache TTL & monotonic safety", async () => {
    yelpCalls = 0;
    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const clock = new SimClock(nowMs);

    const off = new YelpMcpVenueProvider({ env: {}, clock });
    expect(off.isConfigured()).toBe(false);
    expect(await off.getVenueTiebreakSignals(ALL_SEED_VENUES[0]!)).toBeNull();
    expect(yelpCalls).toBe(0);

    // Attempt to set 72h TTL -> strictly clamped to 24h
    const on = new YelpMcpVenueProvider({
      env: { PLATFORM_ENV: "dev", YELP_MCP_URL: `${twinBaseUrl}/mcp/yelp` },
      clock,
      cacheTtlMs: 72 * HOUR,
    });
    expect(on.isConfigured()).toBe(true);
    expect(on.effectiveCacheTtlMs).toBe(24 * HOUR);

    const venue = foursquareOsSeedCatalog("nyc")[0]!;
    const first = await on.getVenueTiebreakSignals(venue);
    expect(first).toMatchObject({
      venueId: venue.id,
      noiseLevel: "quiet",
      servesVegetarian: true,
      servesVegan: true,
      halalFriendly: true,
      glutenFreeFriendly: true,
      cacheHit: false,
      fetchedAt: nowMs,
      expiresAt: nowMs + 24 * HOUR,
    });
    expect(yelpCalls).toBe(1);

    // 23h later -> cache hit (0 extra network calls)
    clock.advance(23 * HOUR);
    const second = await on.getVenueTiebreakSignals(venue);
    expect(second?.cacheHit).toBe(true);
    expect(yelpCalls).toBe(1);

    // 25h after initial fetch -> cache expired, re-fetches cleanly
    clock.advance(2 * HOUR);
    const third = await on.getVenueTiebreakSignals(venue);
    expect(third?.cacheHit).toBe(false);
    expect(yelpCalls).toBe(2);

    // Alcohol-centric signal tightens minor safety monotonically
    const tightenVenue: VenueRecord = { ...venue, id: "bar-tighten" };
    const tightSig = await on.getVenueTiebreakSignals(tightenVenue);
    expect(tightSig?.alcoholCentric).toBe(true);
    const tightened = applyYelpTiebreakSignals(tightenVenue, tightSig!);
    expect(tightened.isAlcoholCentric).toBe(true);
    expect(tightened.allAges).toBe(false);
    expect(tightened.ageMin).toBeGreaterThanOrEqual(21);
  });

  test("parseGoogleHours expands 24/7 single-period across all 7 days; YelpFusion handles missing search hours & errors; YelpMcp works with public HTTPS in prod + yelp_agent SSE fallback", async () => {
    const slots = parseGoogleHours({ periods: [{ open: { day: 0, hour: 0, minute: 0 } }] });
    expect(slots).toHaveLength(7);
    expect(slots.map(s => s.weekday)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(slots.every(s => s.openMin === 0 && s.closeMin === 1440)).toBe(true);

    // YelpFusionProvider: real /businesses/search omits `hours`; verifyVenueOpen safely handles network/JSON errors
    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const yelp = new YelpFusionProvider({
      apiKey: "y-key",
      fetchImpl: async (input) => {
        if (String(input).includes("/businesses/search")) {
          return Response.json({
            businesses: [{
              id: "b-no-hours",
              name: "Parkside Coffee",
              is_closed: false,
              coordinates: { latitude: 40.72, longitude: -73.99 },
              categories: [{ alias: "coffee", title: "Coffee & Tea" }],
              location: { display_address: ["10 Main St", "New York, NY"] },
              rating: 4.5,
            }],
          });
        }
        return new Response("not-json{", { status: 200 });
      },
    });
    const searched = await yelp.searchVenues({ city: "nyc", lat: 40.72, lng: -73.99 }, nowMs);
    expect(searched).toHaveLength(1);
    expect(searched[0]!.hours).toEqual([]);
    expect(searched[0]!.lastVerifiedAt).toBe(0);
    const verified = await yelp.verifyVenueOpen(searched[0]!, nowMs);
    expect(verified.status).toBe("unknown");

    // YelpMcpVenueProvider: allows public HTTPS in production, sends initialize + Accept SSE, falls back to yelp_agent
    const seenMethods: string[] = [];
    const seenTools: string[] = [];
    const prodMcp = new YelpMcpVenueProvider({
      env: { PLATFORM_ENV: "production", YELP_MCP_URL: "https://yelp-mcp.example.com/mcp" },
      clock: new SimClock(nowMs),
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("accept")).toBe("application/json, text/event-stream");
        const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method?: string; params?: { name?: string } };
        seenMethods.push(body.method ?? "");
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26", capabilities: {} } }),
            { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "prod-sess-7" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        expect(headers.get("mcp-session-id")).toBe("prod-sess-7");
        seenTools.push(body.params?.name ?? "");
        if (body.params?.name === "yelp_venue_tiebreak") {
          return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Tool not found" } });
        }
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "This cafe has a quiet atmosphere with vegetarian and gluten-free options." }] },
          })}\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    expect(prodMcp.isConfigured()).toBe(true);
    const sig = await prodMcp.getVenueTiebreakSignals(ALL_SEED_VENUES[0]!);
    expect(seenMethods).toEqual(["initialize", "notifications/initialized", "tools/call", "tools/call"]);
    expect(seenTools).toEqual(["yelp_venue_tiebreak", "yelp_agent"]);
    expect(sig?.noiseLevel).toBe("quiet");
    expect(sig?.servesVegetarian).toBe(true);
    expect(sig?.glutenFreeFriendly).toBe(true);
  });
});

describe("bar/cafe hybrid venues are recorded as bars, not ageMin-0 coffee shops", () => {
  const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
  const query = { city: "nyc", lat: 40.72, lng: -73.99 };

  test("GooglePlacesProvider: alcohol types win over cafe-like types; plain cafe unchanged, bar+restaurant stays alcohol-centric", async () => {
    const google = new GooglePlacesProvider({
      apiKey: "g-key",
      fetchImpl: async () =>
        Response.json({
          places: [
            { id: "p-bar-cafe", displayName: { text: "Bar Cafe" }, formattedAddress: "1 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["bar", "cafe", "coffee_shop"] },
            { id: "p-brew-cafe", displayName: { text: "Brew Cafe" }, formattedAddress: "2 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["brewery", "cafe"] },
            { id: "p-wine-cafe", displayName: { text: "Wine Cafe" }, formattedAddress: "3 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["wine_bar", "cafe"] },
            { id: "p-club-cafe", displayName: { text: "Club Cafe" }, formattedAddress: "4 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["night_club", "cafe"] },
            { id: "p-pub-cafe", displayName: { text: "Pub Cafe" }, formattedAddress: "5 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["pub", "cafe", "coffee_shop"] },
            { id: "p-liquor-cafe", displayName: { text: "Liquor Cafe" }, formattedAddress: "6 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["liquor_store", "cafe"] },
            { id: "p-plain-cafe", displayName: { text: "Plain Cafe" }, formattedAddress: "7 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["cafe"] },
            { id: "p-bar-diner", displayName: { text: "Bar Diner" }, formattedAddress: "8 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["bar", "restaurant"] },
            { id: "p-bar-rest-cafe", displayName: { text: "Bar Rest Cafe" }, formattedAddress: "9 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["bar", "restaurant", "cafe"] },
            { id: "p-club-rest-cafe", displayName: { text: "Club Rest Cafe" }, formattedAddress: "10 Main St, New York, NY", location: { latitude: 40.72, longitude: -73.99 }, businessStatus: "OPERATIONAL", types: ["night_club", "restaurant", "cafe"] },
          ],
        }),
    });
    const venues = await google.searchVenues(query, nowMs);
    expect(venues).toHaveLength(10);
    const byId = new Map(venues.map(v => [v.id, v]));
    const barCafe = byId.get("gplaces-p-bar-cafe")!;
    expect(barCafe.category).toBe("cocktail_bar");
    expect(barCafe.ageMin).toBe(21);
    expect(barCafe.isBarOnly).toBe(true);
    expect(barCafe.isAlcoholCentric).toBe(true);
    const brewCafe = byId.get("gplaces-p-brew-cafe")!;
    expect(brewCafe.category).toBe("brewery");
    expect(brewCafe.ageMin).toBe(21);
    const wineCafe = byId.get("gplaces-p-wine-cafe")!;
    expect(wineCafe.category).toBe("wine_bar");
    expect(wineCafe.ageMin).toBe(21);
    const clubCafe = byId.get("gplaces-p-club-cafe")!;
    expect(clubCafe.category).toBe("cocktail_bar");
    expect(clubCafe.ageMin).toBe(21);
    expect(clubCafe.isBarOnly).toBe(true);
    const pubCafe = byId.get("gplaces-p-pub-cafe")!;
    expect(pubCafe.category).toBe("cocktail_bar");
    expect(pubCafe.ageMin).toBe(21);
    expect(pubCafe.isBarOnly).toBe(true);
    const liquorCafe = byId.get("gplaces-p-liquor-cafe")!;
    expect(liquorCafe.category).toBe("cocktail_bar");
    expect(liquorCafe.ageMin).toBe(21);
    expect(liquorCafe.isBarOnly).toBe(true);
    const plainCafe = byId.get("gplaces-p-plain-cafe")!;
    expect(plainCafe.category).toBe("coffee_shop");
    expect(plainCafe.ageMin).toBe(0);
    const barDiner = byId.get("gplaces-p-bar-diner")!;
    expect(barDiner.category).toBe("cocktail_bar");
    expect(barDiner.ageMin).toBe(21);
    expect(barDiner.isBarOnly).toBe(false);
    expect(barDiner.alcoholOptional).toBe(true);
    const barRestCafe = byId.get("gplaces-p-bar-rest-cafe")!;
    expect(barRestCafe.category).toBe("cocktail_bar");
    expect(barRestCafe.ageMin).toBe(21);
    const clubRestCafe = byId.get("gplaces-p-club-rest-cafe")!;
    expect(clubRestCafe.category).toBe("cocktail_bar");
    expect(clubRestCafe.ageMin).toBe(21);
  });

  test("YelpFusionProvider: alcohol categories win over coffee/cafe; plain coffee unchanged, food_hall+bar stays alcohol-centric", async () => {
    const yelp = new YelpFusionProvider({
      apiKey: "y-key",
      fetchImpl: async () =>
        Response.json({
          businesses: [
            { id: "b-bar-cafe", name: "Bar Cafe", is_closed: false, coordinates: { latitude: 40.72, longitude: -73.99 }, categories: [{ alias: "bars", title: "Bars" }, { alias: "cafes", title: "Cafes" }], location: { display_address: ["1 Main St", "New York, NY"] }, rating: 4.5 },
            { id: "b-cocktail-coffee", name: "Cocktail Coffee", is_closed: false, coordinates: { latitude: 40.72, longitude: -73.99 }, categories: [{ alias: "cocktailbars", title: "Cocktail Bars" }, { alias: "coffee", title: "Coffee & Tea" }], location: { display_address: ["2 Main St", "New York, NY"] }, rating: 4.5 },
            { id: "b-pub-cafe", name: "Pub Cafe", is_closed: false, coordinates: { latitude: 40.72, longitude: -73.99 }, categories: [{ alias: "pubs", title: "Pubs" }, { alias: "cafes", title: "Cafes" }], location: { display_address: ["3 Main St", "New York, NY"] }, rating: 4.5 },
            { id: "b-dance-coffee", name: "Dance Coffee", is_closed: false, coordinates: { latitude: 40.72, longitude: -73.99 }, categories: [{ alias: "danceclubs", title: "Dance Clubs" }, { alias: "coffee", title: "Coffee & Tea" }], location: { display_address: ["4 Main St", "New York, NY"] }, rating: 4.5 },
            { id: "b-plain-coffee", name: "Plain Coffee", is_closed: false, coordinates: { latitude: 40.72, longitude: -73.99 }, categories: [{ alias: "coffee", title: "Coffee & Tea" }], location: { display_address: ["5 Main St", "New York, NY"] }, rating: 4.5 },
            { id: "b-foodhall-bar", name: "Food Hall Bar", is_closed: false, coordinates: { latitude: 40.72, longitude: -73.99 }, categories: [{ alias: "food_court", title: "Food Court" }, { alias: "bars", title: "Bars" }], location: { display_address: ["6 Main St", "New York, NY"] }, rating: 4.5 },
          ],
        }),
    });
    const venues = await yelp.searchVenues(query, nowMs);
    expect(venues).toHaveLength(6);
    const byId = new Map(venues.map(v => [v.id, v]));
    const barCafe = byId.get("yelp-b-bar-cafe")!;
    expect(barCafe.category).toBe("cocktail_bar");
    expect(barCafe.ageMin).toBe(21);
    expect(barCafe.isBarOnly).toBe(true);
    const cocktailCoffee = byId.get("yelp-b-cocktail-coffee")!;
    expect(cocktailCoffee.category).toBe("cocktail_bar");
    expect(cocktailCoffee.ageMin).toBe(21);
    const pubCafe = byId.get("yelp-b-pub-cafe")!;
    expect(pubCafe.category).toBe("cocktail_bar");
    expect(pubCafe.ageMin).toBe(21);
    expect(pubCafe.isBarOnly).toBe(true);
    const danceCoffee = byId.get("yelp-b-dance-coffee")!;
    expect(danceCoffee.category).toBe("cocktail_bar");
    expect(danceCoffee.ageMin).toBe(21);
    const plainCoffee = byId.get("yelp-b-plain-coffee")!;
    expect(plainCoffee.category).toBe("coffee_shop");
    expect(plainCoffee.ageMin).toBe(0);
    const foodhallBar = byId.get("yelp-b-foodhall-bar")!;
    expect(foodhallBar.category).toBe("cocktail_bar");
    expect(foodhallBar.ageMin).toBe(21);
  });
});

describe("buildVenueReservationDeepLink (Resy & OpenTable deep-links ONLY, zero scraping)", () => {
  test("builds validated Resy and OpenTable deep-links from venue metadata and explicit slugs", () => {
    const nycStart = fromLocal(2026, 11, 20, 19, "America/New_York");
    const lilia = foursquareOsSeedCatalog("nyc").find(v => v.resySlug === "ny/lilia")!;
    const resyLink = buildVenueReservationDeepLink({ venue: lilia, startMs: nycStart, partySize: 2 });
    expect(resyLink).toEqual({
      provider: "resy",
      url: "https://resy.com/cities/ny/lilia?date=2026-11-20&seats=2",
    });

    const sfStart = fromLocal(2026, 11, 20, 19, "America/Los_Angeles");
    const nopa = foursquareOsSeedCatalog("sf").find(v => v.openTableSlug === "nopa-san-francisco")!;
    const otLink = buildVenueReservationDeepLink({ venue: nopa, startMs: sfStart, partySize: 4 });
    expect(otLink).toEqual({
      provider: "opentable",
      url: "https://www.opentable.com/r/nopa-san-francisco?covers=4&dateTime=2026-11-20T19%3A00",
    });

    // City-inferred Resy slug without prefix
    const inferred = buildVenueReservationDeepLink({ provider: "resy", city: "miami", slug: "mandolin-aegean-bistro", partySize: 99 });
    expect(inferred).toEqual({
      provider: "resy",
      url: "https://resy.com/cities/mia/mandolin-aegean-bistro?seats=12",
    });
  });

  test("rejects traversal, smuggling, invalid hosts, and malformed slugs", () => {
    const badInputs = [
      { provider: "resy" as const, city: "nyc", slug: "../evil" },
      { provider: "resy" as const, city: "nyc", slug: "ny/lilia?evil=1" },
      { provider: "resy" as const, city: "nyc", slug: "ny/lilia#frag" },
      { provider: "resy" as const, city: "nyc", slug: "https://evil.com/lilia" },
      { provider: "resy" as const, city: "nyc", slug: "evil@resy.com/lilia" },
      { provider: "resy" as const, city: "unknown", slug: "lilia" },
      { provider: "opentable" as const, slug: "foo/bar" },
      { provider: "opentable" as const, slug: "bad slug with spaces" },
      { provider: "opentable" as const, slug: "" },
    ];
    for (const input of badInputs) {
      expect(buildVenueReservationDeepLink(input), JSON.stringify(input)).toBeUndefined();
    }
  });
});

describe("bar/cafe hybrid venue classification safety (#3585)", () => {
  test("GooglePlacesProvider & GooglePlacesNewVenueProvider classify bar/cafe hybrids as alcohol-centric ageMin 21", async () => {
    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const hybridPlaces = [
      {
        id: "ChIJ-hybrid-cafe-bar",
        displayName: { text: "Espresso & Gin" },
        formattedAddress: "10 Mercer St, New York, NY",
        location: { latitude: 40.723, longitude: -74.001 },
        businessStatus: "OPERATIONAL",
        types: ["cafe", "coffee_shop", "bar"],
      },
      {
        id: "ChIJ-hybrid-bakery-wine",
        displayName: { text: "Croissant & Natural Wine" },
        formattedAddress: "20 Crosby St, New York, NY",
        location: { latitude: 40.722, longitude: -73.999 },
        businessStatus: "OPERATIONAL",
        types: ["bakery", "wine_bar"],
      },
      {
        id: "ChIJ-hybrid-cafe-brewery",
        displayName: { text: "Roast & Taproom" },
        formattedAddress: "30 Berry St, Brooklyn, NY",
        location: { latitude: 40.718, longitude: -73.959 },
        businessStatus: "OPERATIONAL",
        types: ["cafe", "brewery"],
      },
      {
        id: "ChIJ-hybrid-cafe-bar-restaurant",
        displayName: { text: "Bistro Cafe & Cocktail Bar" },
        formattedAddress: "40 Bedford Ave, Brooklyn, NY",
        location: { latitude: 40.719, longitude: -73.957 },
        businessStatus: "OPERATIONAL",
        types: ["cafe", "bar", "restaurant"],
      },
      {
        id: "ChIJ-pure-cafe",
        displayName: { text: "Morning Pour Over" },
        formattedAddress: "50 Spring St, New York, NY",
        location: { latitude: 40.723, longitude: -73.997 },
        businessStatus: "OPERATIONAL",
        types: ["cafe", "coffee_shop"],
        goodForChildren: true,
        servesBeer: false,
        servesWine: false,
        servesCocktails: false,
      },
    ];
    const fetchMock = (async () => Response.json({ places: hybridPlaces })) as unknown as typeof fetch;

    const legacy = new GooglePlacesProvider({ apiKey: "g-key", fetchImpl: fetchMock });
    const legacyResults = await legacy.searchVenues({ city: "nyc", lat: 40.72, lng: -74.0 }, nowMs);
    expect(legacyResults).toHaveLength(5);

    const newProvider = new GooglePlacesNewVenueProvider({
      baseUrl: "http://127.0.0.1:4999/google/places",
      apiKey: "g-key",
      fetchImpl: fetchMock,
    });
    const newResults = await newProvider.searchVenues({ city: "nyc", lat: 40.72, lng: -74.0 }, nowMs);
    expect(newResults).toHaveLength(5);

    for (const list of [legacyResults, newResults]) {
      for (const id of ["ChIJ-hybrid-cafe-bar", "ChIJ-hybrid-bakery-wine", "ChIJ-hybrid-cafe-brewery", "ChIJ-hybrid-cafe-bar-restaurant"]) {
        const v = list.find(x => x.googlePlaceId === id)!;
        expect(v.ageMin, id).toBe(21);
        expect(v.isAlcoholCentric, id).toBe(true);
        expect(v.allAges, id).toBe(false);
        expect(isVenueAllAges(v), id).toBe(false);
      }
      const pureCafe = list.find(x => x.googlePlaceId === "ChIJ-pure-cafe")!;
      expect(pureCafe.category).toBe("coffee_shop");
      expect(pureCafe.ageMin).toBe(0);
      expect(pureCafe.isAlcoholCentric).toBe(false);
    }
  });

  test("YelpFusionProvider classifies bar/cafe hybrids as alcohol-centric ageMin 21", async () => {
    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const yelp = new YelpFusionProvider({
      apiKey: "y-key",
      fetchImpl: async () =>
        Response.json({
          businesses: [
            {
              id: "yelp-cafe-bar",
              name: "Day Coffee Night Bar",
              is_closed: false,
              coordinates: { latitude: 40.72, longitude: -73.99 },
              categories: [{ alias: "coffee", title: "Coffee & Tea" }, { alias: "bars", title: "Bars" }],
              location: { display_address: ["10 Main St", "New York, NY"] },
            },
            {
              id: "yelp-cafe-winebar",
              name: "Cafe & Wine",
              is_closed: false,
              coordinates: { latitude: 40.72, longitude: -73.99 },
              categories: [{ alias: "cafes", title: "Cafes" }, { alias: "wine_bars", title: "Wine Bars" }],
              location: { display_address: ["12 Main St", "New York, NY"] },
            },
            {
              id: "yelp-bakery-brewery",
              name: "Bread & Brews",
              is_closed: false,
              coordinates: { latitude: 40.72, longitude: -73.99 },
              categories: [{ alias: "bakeries", title: "Bakeries" }, { alias: "breweries", title: "Breweries" }],
              location: { display_address: ["14 Main St", "New York, NY"] },
            },
            {
              id: "yelp-cafe-pub",
              name: "Espresso Pub",
              is_closed: false,
              coordinates: { latitude: 40.72, longitude: -73.99 },
              categories: [{ alias: "cafes", title: "Cafes" }, { alias: "pubs", title: "Pubs" }],
              location: { display_address: ["16 Main St", "New York, NY"] },
            },
            {
              id: "yelp-pure-coffee",
              name: "Plain Beans",
              is_closed: false,
              coordinates: { latitude: 40.72, longitude: -73.99 },
              categories: [{ alias: "coffee", title: "Coffee & Tea" }],
              location: { display_address: ["18 Main St", "New York, NY"] },
            },
          ],
        }),
    });
    const results = await yelp.searchVenues({ city: "nyc", lat: 40.72, lng: -73.99 }, nowMs);
    expect(results).toHaveLength(5);
    for (const id of ["yelp-yelp-cafe-bar", "yelp-yelp-cafe-winebar", "yelp-yelp-bakery-brewery", "yelp-yelp-cafe-pub"]) {
      const v = results.find(x => x.id === id)!;
      expect(v.ageMin, id).toBe(21);
      expect(v.isAlcoholCentric, id).toBe(true);
      expect(v.allAges, id).toBe(false);
      expect(isVenueAllAges(v), id).toBe(false);
    }
    const pure = results.find(x => x.id === "yelp-yelp-pure-coffee")!;
    expect(pure.category).toBe("coffee_shop");
    expect(pure.ageMin).toBe(0);
    expect(pure.isAlcoholCentric).toBe(false);
  });
});

describe("venue-provider invariants", () => {
  test("contains zero Date.now() or zero-arg new Date() calls", () => {
    const src = readFileSync(new URL("../src/venue-provider.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\bDate\.now\s*\(/);
    expect(src).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
  });
});
