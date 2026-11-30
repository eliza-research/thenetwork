import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES } from "../../core/src/index.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { CompositeVenueProvider } from "../../platform/src/venue-provider.ts";
import { venueProviderFromEnv } from "../service/service.ts";

describe("NetworkService CompositeVenueProvider env wiring", () => {
  const fixedClock = { now: () => Date.parse("2026-11-29T12:00:00Z") };
  const fakePool = {} as unknown as SQL;

  test("returns undefined and makes zero network calls when neither API key is configured", () => {
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    };
    expect(venueProviderFromEnv(fakePool, fixedClock, {}, spyFetch)).toBeUndefined();
    expect(
      venueProviderFromEnv(fakePool, fixedClock, { GOOGLE_PLACES_API_KEY: "  ", YELP_API_KEY: "" }, spyFetch),
    ).toBeUndefined();
    expect(fetchCalls).toBe(0);
  });

  test("instantiates CompositeVenueProvider when GOOGLE_PLACES_API_KEY or YELP_API_KEY is set without firing eager requests", () => {
    let fetchCalls = 0;
    const spyFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    };

    const googleOnly = venueProviderFromEnv(
      fakePool,
      fixedClock,
      { GOOGLE_PLACES_API_KEY: "test-google-key" },
      spyFetch,
    );
    expect(googleOnly).toBeInstanceOf(CompositeVenueProvider);

    const yelpOnly = venueProviderFromEnv(
      fakePool,
      fixedClock,
      { YELP_API_KEY: "test-yelp-key" },
      spyFetch,
    );
    expect(yelpOnly).toBeInstanceOf(CompositeVenueProvider);

    const both = venueProviderFromEnv(
      fakePool,
      fixedClock,
      { GOOGLE_PLACES_API_KEY: "test-google-key", YELP_API_KEY: "test-yelp-key" },
      spyFetch,
    );
    expect(both).toBeInstanceOf(CompositeVenueProvider);
    expect(fetchCalls).toBe(0);
  });

  test("spends the last open-check request on the provider that owns the venue ID", async () => {
    const paths: string[] = [];
    const captureFetch: typeof fetch = async url => {
      paths.push(url.toString());
      return new Response("{}", { status: 404 });
    };
    const provider = venueProviderFromEnv(fakePool, fixedClock, {
      GOOGLE_PLACES_API_KEY: "test-google-key",
      YELP_API_KEY: "test-yelp-key",
    }, captureFetch)!;
    const venue = { ...ALL_SEED_VENUES[0]!, lastVerifiedAt: 0 };
    const unknown = await provider.verifyVenueOpenBeforeRecommend(venue, { maxProviderCalls: 1 });
    expect(unknown.providerCallsMade).toBe(0);
    expect(paths).toEqual([]);
    const result = await provider.verifyVenueOpenBeforeRecommend({
      ...venue, id: "fixture-yelp-venue", source: "listing", externalPlaceId: "fixture-yelp-id",
    }, { maxProviderCalls: 1 });
    expect(result.providerCallsMade).toBe(1);
    expect(paths).toEqual(["https://api.yelp.com/v3/businesses/fixture-yelp-id"]);

    paths.length = 0;
    const twoListings = await provider.verifyVenueOpenBeforeRecommend({
      ...venue, id: "fixture-two-listings", googlePlaceId: "fixture-google-id", yelpId: "fixture-other-yelp-id",
    }, { maxProviderCalls: 2 });
    expect(twoListings.providerCallsMade).toBe(2);
    expect(paths).toEqual([
      "https://places.googleapis.com/v1/places/fixture-google-id",
      "https://api.yelp.com/v3/businesses/fixture-other-yelp-id",
    ]);
  });
});
