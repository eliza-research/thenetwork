import { describe, expect, test } from "vitest";
import { fromLocal, isVenueAllAges } from "../../core/src/index.ts";
import { YelpFusionProvider } from "../src/venue-provider.ts";

const BAR_ALIASES = [
  "sportsbars",
  "beerbar",
  "gaybars",
  "hookahbars",
  "hookah_bars",
  "lounges",
  "tiki_bars",
  "whiskeybars",
  "champagne_bars",
] as const;

function business(id: string, aliases: string[]) {
  return {
    id,
    name: id,
    is_closed: false,
    coordinates: { latitude: 40.72, longitude: -73.99 },
    categories: aliases.map(alias => ({ alias, title: alias })),
    location: { display_address: ["10 Main St", "New York, NY"] },
  };
}

describe("Yelp bar alias age gate", () => {
  test("multi-category diner/bar businesses are alcohol-centric ageMin 21", async () => {
    const businesses = [
      ...BAR_ALIASES.map(alias => business(`diner-${alias}`, ["diners", alias])),
      business("pure-diner", ["diners"]),
      business("pure-coffee", ["coffee"]),
    ];
    const yelp = new YelpFusionProvider({
      apiKey: "y-key",
      fetchImpl: async () => Response.json({ businesses }),
    });
    const results = await yelp.searchVenues(
      { city: "nyc", lat: 40.72, lng: -73.99 },
      fromLocal(2026, 11, 18, 14, "America/New_York"),
    );
    expect(results).toHaveLength(businesses.length);
    for (const alias of BAR_ALIASES) {
      const venue = results.find(v => v.id === `yelp-diner-${alias}`)!;
      expect(venue.ageMin, alias).toBe(21);
      expect(venue.isAlcoholCentric, alias).toBe(true);
      expect(venue.isBarOnly, alias).toBe(true);
      expect(venue.alcoholOptional, alias).toBe(false);
      expect(isVenueAllAges(venue), alias).toBe(false);
    }
    const diner = results.find(v => v.id === "yelp-pure-diner")!;
    expect(diner.category).toBe("diner");
    expect(diner.ageMin).toBe(0);
    expect(diner.isAlcoholCentric).toBe(false);
    const coffee = results.find(v => v.id === "yelp-pure-coffee")!;
    expect(coffee.category).toBe("coffee_shop");
    expect(coffee.ageMin).toBe(0);
    expect(coffee.isAlcoholCentric).toBe(false);
  });
});
