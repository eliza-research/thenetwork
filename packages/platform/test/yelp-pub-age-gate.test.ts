import { describe, expect, test } from "vitest";
import { fromLocal } from "../../core/src/index.ts";
import { YelpFusionProvider } from "../src/venue-provider.ts";

describe("Yelp pub categories carry the adult age gate", () => {
  test("pubs and gastropubs are not recorded as ageMin-0 diners", async () => {
    const nowMs = fromLocal(2026, 11, 18, 14, "America/New_York");
    const yelp = new YelpFusionProvider({
      apiKey: "test-key",
      fetchImpl: async () => Response.json({
        businesses: [
          {
            id: "pub-1",
            name: "The Corner Pub",
            is_closed: false,
            coordinates: { latitude: 40.72, longitude: -73.99 },
            categories: [{ alias: "pubs", title: "Pubs" }],
            location: { display_address: ["10 Main St", "New York, NY"] },
            rating: 4.5,
          },
          {
            id: "gastropub-1",
            name: "The Gastropub",
            is_closed: false,
            coordinates: { latitude: 40.73, longitude: -73.99 },
            categories: [{ alias: "gastropubs", title: "Gastropubs" }],
            location: { display_address: ["12 Main St", "New York, NY"] },
            rating: 4.4,
          },
          {
            id: "brewpub-1",
            name: "The Brewpub",
            is_closed: false,
            coordinates: { latitude: 40.745, longitude: -73.99 },
            categories: [{ alias: "brewpubs", title: "Brewpubs" }, { alias: "restaurants", title: "Restaurants" }],
            location: { display_address: ["15 Main St", "New York, NY"] },
            rating: 4.6,
          },
          {
            id: "public-services-1",
            name: "Public Services Office",
            is_closed: false,
            coordinates: { latitude: 40.75, longitude: -73.99 },
            categories: [{ alias: "publicservicesgovt", title: "Public Services & Government" }],
            location: { display_address: ["16 Main St", "New York, NY"] },
            rating: 4.2,
          },
          {
            id: "public-plaza-1",
            name: "Public Plaza",
            is_closed: false,
            coordinates: { latitude: 40.76, longitude: -73.99 },
            categories: [{ alias: "publicplazas", title: "Public Plazas" }],
            location: { display_address: ["18 Main St", "New York, NY"] },
            rating: 4.1,
          },
          {
            id: "diner-1",
            name: "Plain Diner",
            is_closed: false,
            coordinates: { latitude: 40.74, longitude: -73.99 },
            categories: [{ alias: "diners", title: "Diners" }],
            location: { display_address: ["14 Main St", "New York, NY"] },
            rating: 4.3,
          },
        ],
      }),
    });

    const venues = await yelp.searchVenues({ city: "nyc", lat: 40.72, lng: -73.99 }, nowMs);
    const byId = new Map(venues.map(v => [v.id, v]));

    for (const id of ["yelp-pub-1", "yelp-gastropub-1", "yelp-brewpub-1"]) {
      expect(byId.get(id)?.ageMin).toBe(21);
      expect(byId.get(id)?.isAlcoholCentric).toBe(true);
      expect(byId.get(id)?.allAges).toBe(false);
    }
    expect(byId.get("yelp-diner-1")?.ageMin).toBe(0);
    expect(byId.get("yelp-diner-1")?.isAlcoholCentric).toBe(false);
    for (const id of ["yelp-public-services-1", "yelp-public-plaza-1"]) {
      expect(byId.get(id)?.ageMin).toBe(0);
      expect(byId.get(id)?.isAlcoholCentric).toBe(false);
      expect(byId.get(id)?.isBarOnly).toBe(false);
    }
  });
});
