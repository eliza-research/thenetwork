import { describe, expect, test } from "vitest";
import {
  getCachedSearch,
  listVenues,
  noiseLevelFromDb,
  noiseLevelToDb,
  recordVenueProviderObservation,
  upsertVenues,
  venueStatusFromDb,
  venueStatusToDb,
  workIntroChannelToDb,
} from "../src/venue-store.ts";
import type { VenueRecord } from "../../core/src/index.ts";

function makeVenue(id: string, overrides: Partial<VenueRecord> = {}): VenueRecord {
  return {
    id,
    name: `Venue ${id}`,
    city: "nyc",
    neighborhood: "SoHo",
    address: "123 Main St",
    lat: 40.72,
    lng: -74.0,
    category: "coffee_casual",
    public: true,
    status: "active",
    priceTier: 2,
    ageMin: 0,
    allAges: true,
    isBarOnly: false,
    isAlcoholCentric: false,
    alcoholOptional: true,
    servesVegetarian: true,
    servesVegan: false,
    wheelchairAccessible: true,
    separateChecks: true,
    walkInGroupCapacity: 6,
    reservationRequired: false,
    noiseLevel: "conversational",
    liveMusicAtNight: false,
    indoor: true,
    outdoor: false,
    weatherSensitive: false,
    arrivalLandmark: "front counter",
    hours: [],
    hobbies: [],
    cuisineTags: [],
    source: "google_places",
    googlePlaceId: "gp-shared",
    lastVerifiedAt: 1_700_000_000_000,
    geoExpiresAt: 1_700_000_500_000,
    closureReports: 0,
    personaPriors: {},
    ...overrides,
  };
}

describe("venue-store own-property maps, limit/timestamp validation, and discovery dedupe", () => {
  test("DB enum mappers reject Object.prototype keys and unknown work intro channels", () => {
    expect(venueStatusFromDb("toString")).toBe("active");
    expect(venueStatusToDb("constructor" as never)).toBe("active");
    expect(noiseLevelFromDb("toString")).toBe("conversational");
    expect(noiseLevelToDb("__proto__" as never)).toBe("conversational");
    expect(() => workIntroChannelToDb("toString" as never)).toThrow(RangeError);
    expect(() => workIntroChannelToDb("invalid_channel" as never)).toThrow(RangeError);
  });

  test("listVenues rejects negative, NaN, or non-finite limits before querying Postgres", async () => {
    let queried = false;
    const pool = Object.assign(
      ((() => {
        queried = true;
        return Promise.resolve([]);
      }) as never),
      { array: (v: unknown) => v },
    );
    await expect(listVenues(pool as never, { limit: -1 })).rejects.toThrow(RangeError);
    await expect(listVenues(pool as never, { limit: Number.NaN })).rejects.toThrow(RangeError);
    await expect(listVenues(pool as never, { limit: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError);
    expect(queried).toBe(false);
    expect(await listVenues(pool as never, { limit: 0 })).toEqual([]);
    expect(queried).toBe(false);
  });

  test("timestamp-accepting helpers fail closed on NaN/Infinity instead of sending Invalid Date", async () => {
    let queried = false;
    const pool = ((() => {
      queried = true;
      return Promise.resolve([]);
    }) as never);
    await expect(getCachedSearch(pool, "k1", Number.NaN)).rejects.toThrow(RangeError);
    await expect(
      recordVenueProviderObservation(pool, makeVenue("v1"), { status: "operational" }, "ntwrk", Number.NaN),
    ).rejects.toThrow(RangeError);
    expect(queried).toBe(false);
  });

  test("upsertVenues(discovery=true) deduplicates rows updated by the refresh query, keeping the refreshed version", async () => {
    let call = 0;
    const baseRow = {
      id: "v1",
      name: "Venue v1",
      city: "nyc",
      neighborhood: "SoHo",
      address: "123 Main St",
      lat: 40.72,
      lon: -74.0,
      category: "coffee_casual",
      status: "active",
      price_tier: 2,
      age_min: 0,
      all_ages: true,
      is_bar_only: false,
      is_alcohol_centric: false,
      alcohol_optional: true,
      serves_vegetarian: true,
      serves_vegan: false,
      wheelchair_accessible: true,
      separate_checks: true,
      walk_in_group_capacity: 6,
      reservation_required: false,
      noise_level: "conversational",
      live_music_at_night: false,
      indoor: true,
      outdoor: false,
      weather_sensitive: false,
      arrival_landmark: "front counter",
      hours: [],
      hobbies: [],
      cuisine_tags: [],
      source: "google_places",
      google_place_id: "gp-shared",
      verified_open_at: new Date(1_700_000_000_000),
      geo_expires_at: new Date(1_700_000_500_000),
      closure_reports: 0,
    };
    const refreshedRow = { ...baseRow, geo_expires_at: new Date(1_700_000_900_000) };
    const tx = Object.assign(
      ((..._args: unknown[]) => {
        call++;
        // Call 1: insert returning baseRow; Call 2: discovery refresh update returning refreshedRow for same id
        return Promise.resolve(call === 1 ? [baseRow] : [refreshedRow]);
      }) as never,
      { json: (v: unknown) => v },
    );
    const saved = await upsertVenues(
      tx as never,
      [makeVenue("v1", { geoExpiresAt: 1_700_000_500_000 }), makeVenue("v2", { geoExpiresAt: 1_700_000_900_000 })],
      undefined,
      true,
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]!.id).toBe("v1");
    expect(saved[0]!.geoExpiresAt).toBe(1_700_000_900_000);
  });
});
