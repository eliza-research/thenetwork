/**
 * Venues Digital Twin: Google Places API (New), Yelp Fusion v3, Optional Yelp MCP Tiebreaker,
 * and Runtime Venue Closure Toggle (`POST /_mock/venues/:id/status`).
 *
 * Matches exact contracts in `packages/platform/src/venue-provider.ts`:
 * - POST /google/places/v1/places:searchNearby (alias /venues/google/v1/places:searchNearby)
 * - GET  /google/places/v1/places/:placeId     (alias /venues/google/v1/places/:placeId)
 *   -> Honors `X-Goog-FieldMask` & `businessStatus` (`OPERATIONAL` | `CLOSED_TEMPORARILY` | `CLOSED_PERMANENTLY`)
 * - POST /mcp/yelp (JSON-RPC 2.0 `tools/call` -> `yelp_venue_tiebreak` / `initialize` / `tools/list`)
 * - GET  /venues/yelp/v3/businesses/search
 * - GET  /venues/yelp/v3/businesses/:id
 * - POST /_mock/venues/:id/status (runtime closure toggle for quarantine & backup-pivot E2E tests)
 *
 * NOTE: Zero Resy/OpenTable scraping endpoints — reservations are deep-link only!
 */

import { CORS_HEADERS } from "../../../../tools/vibestack/vibestack/emulate/server.ts";
import { jsonResponse, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import type { SeedVenue } from "../seeds/types.ts";
import type { MockSessionState } from "../state.ts";
import { getCitizensRegistry } from "./citizens.ts";

export type TwinGoogleBusinessStatus = "OPERATIONAL" | "CLOSED_TEMPORARILY" | "CLOSED_PERMANENTLY";

export interface TwinVenueRecord {
  readonly placeId: string;
  readonly yelpId: string;
  readonly city: "nyc" | "sf" | "la" | "chicago" | "miami";
  readonly neighborhood: string;
  readonly displayName: string;
  readonly formattedAddress: string;
  readonly lat: number;
  readonly lng: number;
  readonly types: readonly string[];
  readonly yelpCategories: ReadonlyArray<{ alias: string; title: string }>;
  readonly priceLevel: "PRICE_LEVEL_FREE" | "PRICE_LEVEL_INEXPENSIVE" | "PRICE_LEVEL_MODERATE" | "PRICE_LEVEL_EXPENSIVE";
  readonly yelpPrice: "$" | "$$" | "$$$";
  readonly rating: number;
  readonly reviewCount: number;
  readonly noiseLevel: "quiet" | "conversational" | "lively" | "loud";
  readonly wheelchairAccessible: boolean;
  readonly goodForChildren: boolean;
  readonly goodForGroups: boolean;
  readonly servesVegetarianFood: boolean;
  readonly servesVegan: boolean;
  readonly halalFriendly: boolean;
  readonly glutenFreeFriendly: boolean;
  readonly servesBeer: boolean;
  readonly servesWine: boolean;
  readonly servesCocktails: boolean;
  readonly reservable: boolean;
  readonly outdoorSeating: boolean;
  businessStatus: TwinGoogleBusinessStatus;
  openNow: boolean;
}

export interface VenuesTwinState {
  venuesByPlaceId: Map<string, TwinVenueRecord>;
  venuesByYelpId: Map<string, TwinVenueRecord>;
}

const DEFAULT_OPENING_PERIODS = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
  open: { day, hour: 8, minute: 0 },
  close: { day, hour: 21, minute: 0 },
}));

const BAR_OPENING_PERIODS = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
  open: { day, hour: 17, minute: 0 },
  close: { day, hour: 23, minute: 30 },
}));

const SEED_VENUES: readonly Omit<TwinVenueRecord, "openNow">[] = [
  // ---- NYC ----
  {
    placeId: "gp_nyc_bleecker_roasters",
    yelpId: "yelp_nyc_bleecker_roasters",
    city: "nyc",
    neighborhood: "West Village",
    displayName: "Bleecker Roasters",
    formattedAddress: "148 Bleecker St, New York, NY 10012",
    lat: 40.7284,
    lng: -74.0001,
    types: ["coffee_shop", "cafe"],
    yelpCategories: [{ alias: "coffee", title: "Coffee & Tea" }],
    priceLevel: "PRICE_LEVEL_INEXPENSIVE",
    yelpPrice: "$",
    rating: 4.6,
    reviewCount: 412,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: true,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_nyc_prospect_books",
    yelpId: "yelp_nyc_prospect_books",
    city: "nyc",
    neighborhood: "Park Slope",
    displayName: "Prospect Books & Tea",
    formattedAddress: "312 7th Ave, Brooklyn, NY 11215",
    lat: 40.6696,
    lng: -73.9803,
    types: ["book_store", "cafe"],
    yelpCategories: [{ alias: "bookstores", title: "Bookstores" }, { alias: "cafes", title: "Cafes" }],
    priceLevel: "PRICE_LEVEL_INEXPENSIVE",
    yelpPrice: "$",
    rating: 4.7,
    reviewCount: 285,
    noiseLevel: "quiet",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: true,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: false,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_nyc_bryant_park",
    yelpId: "yelp_nyc_bryant_park",
    city: "nyc",
    neighborhood: "Midtown",
    displayName: "Bryant Park Reading Room",
    formattedAddress: "42nd St & 6th Ave, New York, NY 10018",
    lat: 40.7536,
    lng: -73.9832,
    types: ["park"],
    yelpCategories: [{ alias: "parks", title: "Parks" }],
    priceLevel: "PRICE_LEVEL_FREE",
    yelpPrice: "$",
    rating: 4.8,
    reviewCount: 1920,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: false,
    servesVegan: false,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_nyc_dimes_bistro",
    yelpId: "yelp_nyc_dimes_bistro",
    city: "nyc",
    neighborhood: "Lower East Side",
    displayName: "Canal Corner Kitchen",
    formattedAddress: "84 Canal St, New York, NY 10002",
    lat: 40.7155,
    lng: -73.9922,
    types: ["restaurant"],
    yelpCategories: [{ alias: "newamerican", title: "New American" }],
    priceLevel: "PRICE_LEVEL_MODERATE",
    yelpPrice: "$$",
    rating: 4.5,
    reviewCount: 340,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: true,
    halalFriendly: false,
    glutenFreeFriendly: true,
    servesBeer: true,
    servesWine: true,
    servesCocktails: false,
    reservable: true,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_nyc_mercer_cocktails",
    yelpId: "yelp_nyc_mercer_cocktails",
    city: "nyc",
    neighborhood: "SoHo",
    displayName: "Mercer Velvet Bar",
    formattedAddress: "102 Mercer St, New York, NY 10012",
    lat: 40.7235,
    lng: -73.9994,
    types: ["bar", "wine_bar"],
    yelpCategories: [{ alias: "cocktailbars", title: "Cocktail Bars" }],
    priceLevel: "PRICE_LEVEL_EXPENSIVE",
    yelpPrice: "$$$",
    rating: 4.4,
    reviewCount: 210,
    noiseLevel: "lively",
    wheelchairAccessible: false,
    goodForChildren: false,
    goodForGroups: true,
    servesVegetarianFood: false,
    servesVegan: false,
    halalFriendly: false,
    glutenFreeFriendly: false,
    servesBeer: true,
    servesWine: true,
    servesCocktails: true,
    reservable: true,
    outdoorSeating: false,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_nyc_temp_closed_cafe",
    yelpId: "yelp_nyc_temp_closed_cafe",
    city: "nyc",
    neighborhood: "Williamsburg",
    displayName: "Bedford Espresso Works",
    formattedAddress: "205 Bedford Ave, Brooklyn, NY 11211",
    lat: 40.7176,
    lng: -73.9577,
    types: ["coffee_shop", "cafe"],
    yelpCategories: [{ alias: "coffee", title: "Coffee & Tea" }],
    priceLevel: "PRICE_LEVEL_INEXPENSIVE",
    yelpPrice: "$",
    rating: 4.3,
    reviewCount: 164,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: false,
    halalFriendly: false,
    glutenFreeFriendly: false,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: false,
    businessStatus: "CLOSED_TEMPORARILY",
  },
  {
    placeId: "gp_nyc_perm_closed_diner",
    yelpId: "yelp_nyc_perm_closed_diner",
    city: "nyc",
    neighborhood: "East Village",
    displayName: "St. Marks Corner Diner",
    formattedAddress: "44 St Marks Pl, New York, NY 10003",
    lat: 40.7289,
    lng: -73.9877,
    types: ["restaurant"],
    yelpCategories: [{ alias: "diners", title: "Diners" }],
    priceLevel: "PRICE_LEVEL_INEXPENSIVE",
    yelpPrice: "$",
    rating: 4.1,
    reviewCount: 95,
    noiseLevel: "conversational",
    wheelchairAccessible: false,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: false,
    halalFriendly: false,
    glutenFreeFriendly: false,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: false,
    businessStatus: "CLOSED_PERMANENTLY",
  },
  // ---- SF ----
  {
    placeId: "gp_sf_valencia_foundry",
    yelpId: "yelp_sf_valencia_foundry",
    city: "sf",
    neighborhood: "Mission",
    displayName: "Valencia Foundry Coffee",
    formattedAddress: "840 Valencia St, San Francisco, CA 94110",
    lat: 37.7592,
    lng: -122.4214,
    types: ["coffee_shop", "cafe"],
    yelpCategories: [{ alias: "coffee", title: "Coffee & Tea" }],
    priceLevel: "PRICE_LEVEL_INEXPENSIVE",
    yelpPrice: "$",
    rating: 4.7,
    reviewCount: 318,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: true,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_sf_hayes_bakery",
    yelpId: "yelp_sf_hayes_bakery",
    city: "sf",
    neighborhood: "Hayes Valley",
    displayName: "Octavia Hearth Bakery",
    formattedAddress: "412 Octavia St, San Francisco, CA 94102",
    lat: 37.7764,
    lng: -122.4243,
    types: ["bakery", "cafe"],
    yelpCategories: [{ alias: "bakeries", title: "Bakeries" }],
    priceLevel: "PRICE_LEVEL_MODERATE",
    yelpPrice: "$$",
    rating: 4.6,
    reviewCount: 245,
    noiseLevel: "quiet",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: false,
    halalFriendly: false,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_sf_northbeach_wine",
    yelpId: "yelp_sf_northbeach_wine",
    city: "sf",
    neighborhood: "North Beach",
    displayName: "Grant Ave Wine Cellar",
    formattedAddress: "1420 Grant Ave, San Francisco, CA 94133",
    lat: 37.7999,
    lng: -122.4076,
    types: ["wine_bar", "bar"],
    yelpCategories: [{ alias: "wine_bars", title: "Wine Bars" }],
    priceLevel: "PRICE_LEVEL_EXPENSIVE",
    yelpPrice: "$$$",
    rating: 4.5,
    reviewCount: 190,
    noiseLevel: "lively",
    wheelchairAccessible: false,
    goodForChildren: false,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: false,
    halalFriendly: false,
    glutenFreeFriendly: false,
    servesBeer: true,
    servesWine: true,
    servesCocktails: true,
    reservable: true,
    outdoorSeating: false,
    businessStatus: "OPERATIONAL",
  },
  // ---- LA ----
  {
    placeId: "gp_la_silverlake_vinyl",
    yelpId: "yelp_la_silverlake_vinyl",
    city: "la",
    neighborhood: "Silver Lake",
    displayName: "Silver Lake Vinyl Cafe",
    formattedAddress: "3510 Sunset Blvd, Los Angeles, CA 90026",
    lat: 34.0887,
    lng: -118.2768,
    types: ["coffee_shop", "cafe"],
    yelpCategories: [{ alias: "coffee", title: "Coffee & Tea" }],
    priceLevel: "PRICE_LEVEL_INEXPENSIVE",
    yelpPrice: "$",
    rating: 4.6,
    reviewCount: 278,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: true,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_la_griffith_lawn",
    yelpId: "yelp_la_griffith_lawn",
    city: "la",
    neighborhood: "Los Feliz",
    displayName: "Griffith Observatory Trailhead Park",
    formattedAddress: "2800 E Observatory Rd, Los Angeles, CA 90027",
    lat: 34.1184,
    lng: -118.3004,
    types: ["park"],
    yelpCategories: [{ alias: "parks", title: "Parks" }],
    priceLevel: "PRICE_LEVEL_FREE",
    yelpPrice: "$",
    rating: 4.8,
    reviewCount: 1540,
    noiseLevel: "quiet",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: false,
    servesVegan: false,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_chi_sawada_coffee",
    yelpId: "yelp_chi_sawada_coffee",
    city: "chicago",
    neighborhood: "West Loop",
    displayName: "Sawada Coffee West Loop",
    formattedAddress: "112 N Green St, Chicago, IL 60607",
    lat: 41.8837,
    lng: -87.6486,
    types: ["cafe", "coffee_shop"],
    yelpCategories: [{ alias: "coffee", title: "Coffee & Tea" }],
    priceLevel: "PRICE_LEVEL_MODERATE",
    yelpPrice: "$$",
    rating: 4.7,
    reviewCount: 740,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: true,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_chi_millennium_park",
    yelpId: "yelp_chi_millennium_park",
    city: "chicago",
    neighborhood: "The Loop",
    displayName: "Millennium Park Lurie Garden",
    formattedAddress: "201 E Randolph St, Chicago, IL 60602",
    lat: 41.8826,
    lng: -87.6226,
    types: ["park"],
    yelpCategories: [{ alias: "parks", title: "Parks" }],
    priceLevel: "PRICE_LEVEL_FREE",
    yelpPrice: "$",
    rating: 4.8,
    reviewCount: 2100,
    noiseLevel: "quiet",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: false,
    servesVegan: false,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_mia_panther_wynwood",
    yelpId: "yelp_mia_panther_wynwood",
    city: "miami",
    neighborhood: "Wynwood",
    displayName: "Panther Coffee Wynwood",
    formattedAddress: "2390 NW 2nd Ave, Miami, FL 33127",
    lat: 25.8000,
    lng: -80.1991,
    types: ["cafe", "coffee_shop"],
    yelpCategories: [{ alias: "coffee", title: "Coffee & Tea" }],
    priceLevel: "PRICE_LEVEL_MODERATE",
    yelpPrice: "$$",
    rating: 4.7,
    reviewCount: 1180,
    noiseLevel: "conversational",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: true,
    servesVegan: true,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
  {
    placeId: "gp_mia_bayfront_park",
    yelpId: "yelp_mia_bayfront_park",
    city: "miami",
    neighborhood: "Downtown Miami",
    displayName: "Bayfront Park Lawn",
    formattedAddress: "301 Biscayne Blvd, Miami, FL 33132",
    lat: 25.7746,
    lng: -80.1859,
    types: ["park"],
    yelpCategories: [{ alias: "parks", title: "Parks" }],
    priceLevel: "PRICE_LEVEL_FREE",
    yelpPrice: "$",
    rating: 4.7,
    reviewCount: 1420,
    noiseLevel: "quiet",
    wheelchairAccessible: true,
    goodForChildren: true,
    goodForGroups: true,
    servesVegetarianFood: false,
    servesVegan: false,
    halalFriendly: true,
    glutenFreeFriendly: true,
    servesBeer: false,
    servesWine: false,
    servesCocktails: false,
    reservable: false,
    outdoorSeating: true,
    businessStatus: "OPERATIONAL",
  },
];

const venuesStates = new WeakMap<MockSessionState, VenuesTwinState>();

function seedVenueToTwinRecord(v: SeedVenue): TwinVenueRecord {
  const priceLevel: TwinVenueRecord["priceLevel"] =
    v.priceLevel <= 0
      ? "PRICE_LEVEL_FREE"
      : v.priceLevel === 1
        ? "PRICE_LEVEL_INEXPENSIVE"
        : v.priceLevel === 2
          ? "PRICE_LEVEL_MODERATE"
          : "PRICE_LEVEL_EXPENSIVE";
  const yelpPrice: TwinVenueRecord["yelpPrice"] =
    v.priceLevel <= 1 ? "$" : v.priceLevel === 2 ? "$$" : "$$$";
  const types = [v.primaryType, ...v.tags.filter((t) => t !== v.primaryType)].slice(0, 4);
  return {
    placeId: v.googlePlaceId,
    yelpId: v.yelpId,
    city: v.city,
    neighborhood: v.neighborhood,
    displayName: v.name,
    formattedAddress: v.address,
    lat: v.lat,
    lng: v.lng,
    types,
    yelpCategories: [{ alias: v.primaryType, title: v.primaryType.replace(/_/g, " ") }],
    priceLevel,
    yelpPrice,
    rating: v.rating,
    reviewCount: 240,
    noiseLevel: v.noiseLevel,
    wheelchairAccessible: v.wheelchairAccessible,
    goodForChildren: v.goodForChildren,
    goodForGroups: v.goodForGroups,
    servesVegetarianFood: v.servesVegetarianFood,
    servesVegan: v.servesVegan,
    halalFriendly: v.halalFriendly,
    glutenFreeFriendly: v.servesVegetarianFood,
    servesBeer: v.servesBeer,
    servesWine: v.servesWine,
    servesCocktails: v.servesCocktails,
    reservable: v.reservable,
    outdoorSeating: v.primaryType === "park",
    businessStatus: v.businessStatus,
    openNow: v.businessStatus === "OPERATIONAL",
  };
}

export function createVenuesTwinState(state?: MockSessionState): VenuesTwinState {
  const venuesByPlaceId = new Map<string, TwinVenueRecord>();
  const venuesByYelpId = new Map<string, TwinVenueRecord>();
  for (const seed of SEED_VENUES) {
    const rec: TwinVenueRecord = {
      ...seed,
      openNow: seed.businessStatus === "OPERATIONAL",
    };
    venuesByPlaceId.set(rec.placeId, rec);
    venuesByYelpId.set(rec.yelpId, rec);
  }
  if (state) {
    const l2 = getLayer2State(state);
    for (const v of l2.venues.values()) {
      if (!venuesByPlaceId.has(v.googlePlaceId)) {
        const rec = seedVenueToTwinRecord(v);
        venuesByPlaceId.set(rec.placeId, rec);
        venuesByYelpId.set(rec.yelpId, rec);
      }
    }
  }
  return { venuesByPlaceId, venuesByYelpId };
}

export function getVenuesTwinState(state: MockSessionState): VenuesTwinState {
  const attached = (state as { venuesState?: VenuesTwinState }).venuesState;
  if (attached) return attached;
  let s = venuesStates.get(state);
  if (!s) {
    s = createVenuesTwinState(state);
    venuesStates.set(state, s);
  }
  return s;
}

export function setTwinVenueStatus(
  state: MockSessionState,
  venueOrPlaceId: string,
  status: TwinGoogleBusinessStatus,
  openNow?: boolean,
): TwinVenueRecord | null {
  const vs = getVenuesTwinState(state);
  const cleanId = venueOrPlaceId.replace(/^(?:gplaces-|yelp-)/, "");
  const found =
    vs.venuesByPlaceId.get(cleanId) ??
    vs.venuesByYelpId.get(cleanId) ??
    [...vs.venuesByPlaceId.values()].find((v) => v.placeId === venueOrPlaceId || v.yelpId === venueOrPlaceId);
  if (!found) return null;
  found.businessStatus = status;
  found.openNow = openNow ?? status === "OPERATIONAL";
  return found;
}

function findVenueOwnerCitizenId(state: MockSessionState, placeId: string): string | undefined {
  const reg = getCitizensRegistry(state);
  for (const c of reg.citizens.values()) {
    if (c.identities.venuePlaceId === placeId) return c.citizenId;
  }
  return undefined;
}

export function summarizeVenuesState(state: MockSessionState): Record<string, unknown> {
  const vs = getVenuesTwinState(state);
  return {
    count: vs.venuesByPlaceId.size,
    venues: [...vs.venuesByPlaceId.values()].map((v) => {
      const ownerCitizenId = findVenueOwnerCitizenId(state, v.placeId);
      return {
        placeId: v.placeId,
        yelpId: v.yelpId,
        city: v.city,
        displayName: v.displayName,
        businessStatus: v.businessStatus,
        openNow: v.openNow,
        ...(ownerCitizenId ? { ownerCitizenId } : {}),
      };
    }),
  };
}

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function parseFieldMask(header: string | null, stripPrefix = ""): Set<string> | null {
  if (!header || !header.trim() || header.trim() === "*") return null;
  const fields = new Set<string>();
  for (const part of header.split(",")) {
    let clean = part.trim();
    if (!clean) continue;
    if (stripPrefix && clean.startsWith(stripPrefix)) {
      clean = clean.slice(stripPrefix.length);
    }
    fields.add(clean);
  }
  return fields.size > 0 ? fields : null;
}

function formatGooglePlacePayload(v: TwinVenueRecord, mask: Set<string> | null): Record<string, unknown> {
  const isBar = v.types.includes("bar") || v.types.includes("wine_bar");
  const periods = isBar ? BAR_OPENING_PERIODS : DEFAULT_OPENING_PERIODS;
  const full: Record<string, unknown> = {
    name: `places/${v.placeId}`,
    id: v.placeId,
    displayName: { text: v.displayName, languageCode: "en" },
    formattedAddress: v.formattedAddress,
    location: { latitude: v.lat, longitude: v.lng },
    priceLevel: v.priceLevel,
    businessStatus: v.businessStatus,
    currentOpeningHours: {
      openNow: v.openNow && v.businessStatus === "OPERATIONAL",
      periods,
    },
    regularOpeningHours: {
      openNow: v.openNow && v.businessStatus === "OPERATIONAL",
      periods,
    },
    types: [...v.types],
    rating: v.rating,
    userRatingCount: v.reviewCount,
    accessibilityOptions: {
      wheelchairAccessibleEntrance: v.wheelchairAccessible,
      wheelchairAccessibleSeating: v.wheelchairAccessible,
      wheelchairAccessibleRestroom: v.wheelchairAccessible,
    },
    goodForChildren: v.goodForChildren,
    goodForGroups: v.goodForGroups,
    servesVegetarianFood: v.servesVegetarianFood,
    servesBeer: v.servesBeer,
    servesWine: v.servesWine,
    servesCocktails: v.servesCocktails,
    reservable: v.reservable,
    outdoorSeating: v.outdoorSeating,
  };
  if (!mask) return full;
  const filtered: Record<string, unknown> = {};
  for (const field of mask) {
    if (field === "*") return full;
    const dotIdx = field.indexOf(".");
    if (dotIdx < 0) {
      if (Object.hasOwn(full, field)) filtered[field] = full[field];
      continue;
    }
    const topKey = field.slice(0, dotIdx);
    const subKey = field.slice(dotIdx + 1);
    const parentVal = full[topKey];
    if (parentVal === undefined) continue;
    if (subKey === "*" || !parentVal || typeof parentVal !== "object" || Array.isArray(parentVal)) {
      filtered[topKey] = parentVal;
      continue;
    }
    const subTop = subKey.split(".")[0]!;
    const parentObj = parentVal as Record<string, unknown>;
    if (!Object.hasOwn(parentObj, subTop)) continue;
    const existing =
      filtered[topKey] && typeof filtered[topKey] === "object" && !Array.isArray(filtered[topKey])
        ? (filtered[topKey] as Record<string, unknown>)
        : {};
    existing[subTop] = parentObj[subTop];
    filtered[topKey] = existing;
  }
  return filtered;
}

const CITY_STATE_ZIP: Record<TwinVenueRecord["city"], { city: string; state: string; zip: string }> = {
  nyc: { city: "New York", state: "NY", zip: "10012" },
  sf: { city: "San Francisco", state: "CA", zip: "94110" },
  la: { city: "Los Angeles", state: "CA", zip: "90026" },
  chicago: { city: "Chicago", state: "IL", zip: "60607" },
  miami: { city: "Miami", state: "FL", zip: "33127" },
};

function formatYelpBusiness(
  v: TwinVenueRecord,
  opts: { includeHours: boolean; distanceMeters?: number },
): Record<string, unknown> {
  const isBar = v.types.includes("bar") || v.types.includes("wine_bar");
  const meta = CITY_STATE_ZIP[v.city] ?? { city: "New York", state: "NY", zip: "10001" };
  const alias = v.yelpId.replace(/^yelp_/, "").replace(/_/g, "-");
  return {
    id: v.yelpId,
    alias,
    name: v.displayName,
    image_url: `https://s3-media0.fl.yelpcdn.com/bphoto/${alias}/o.jpg`,
    is_closed: v.businessStatus === "CLOSED_PERMANENTLY" || v.businessStatus === "CLOSED_TEMPORARILY",
    url: `https://www.yelp.com/biz/${alias}`,
    review_count: v.reviewCount,
    categories: [...v.yelpCategories],
    rating: v.rating,
    coordinates: { latitude: v.lat, longitude: v.lng },
    transactions: [],
    price: v.yelpPrice,
    location: {
      address1: v.formattedAddress.split(",")[0]?.trim() ?? v.formattedAddress,
      address2: "",
      address3: null,
      city: meta.city,
      zip_code: meta.zip,
      country: "US",
      state: meta.state,
      display_address: v.formattedAddress.split(",").map((s) => s.trim()),
    },
    phone: "+12125550199",
    display_phone: "(212) 555-0199",
    ...(opts.distanceMeters !== undefined ? { distance: Number(opts.distanceMeters.toFixed(2)) } : {}),
    ...(opts.includeHours
      ? {
          hours: [
            {
              hours_type: "REGULAR",
              is_open_now: v.openNow && v.businessStatus === "OPERATIONAL",
              open: [0, 1, 2, 3, 4, 5, 6].map((day) => ({
                day,
                start: isBar ? "1700" : "0800",
                end: isBar ? "2330" : "2100",
                is_overnight: false,
              })),
            },
          ],
        }
      : {}),
  };
}

function mcpResponse(
  rpcPayload: Record<string, unknown>,
  req: Request,
  headers: Record<string, string>,
): Response {
  const accept = (req.headers.get("accept") ?? "").toLowerCase();
  const wantsSseOnly = accept.includes("text/event-stream") && !accept.includes("application/json");
  if (wantsSseOnly) {
    const body = `event: message\ndata: ${JSON.stringify(rpcPayload)}\n\n`;
    return new Response(body, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        ...headers,
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  }
  return jsonResponse(rpcPayload, 200, headers);
}

const VENUES_RATE_LIMIT = { limit: 240, windowMs: 60_000 };

export async function handleVenuesRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const nowMs = ctx.registry.clock.now();

  // ---- Runtime Closure Toggle Control Plane ----
  const toggleMatch = /^\/_mock\/venues\/([^/]+)\/status$/.exec(path);
  if (toggleMatch && (req.method === "POST" || req.method === "PUT")) {
    const id = decodeURIComponent(toggleMatch[1]!);
    const body = await parseJsonBody(req);
    const rawStatus = strField(body, "status", "OPERATIONAL").toUpperCase();
    const mapped: TwinGoogleBusinessStatus =
      rawStatus === "CLOSED_TEMPORARILY" || rawStatus === "CLOSED_TEMPORARY"
        ? "CLOSED_TEMPORARILY"
        : rawStatus === "CLOSED_PERMANENTLY" || rawStatus === "CLOSED_PERMANENT"
          ? "CLOSED_PERMANENTLY"
          : "OPERATIONAL";
    const openNow = typeof body.openNow === "boolean" ? body.openNow : undefined;
    const updated = setTwinVenueStatus(ctx.state, id, mapped, openNow);
    if (!updated) {
      return { service: "venues", response: jsonResponse({ ok: false, error: `Venue ${id} not found` }, 404) };
    }
    return {
      service: "venues",
      response: jsonResponse({
        ok: true,
        placeId: updated.placeId,
        yelpId: updated.yelpId,
        businessStatus: updated.businessStatus,
        openNow: updated.openNow,
      }),
      requestSummary: { id, status: mapped },
      responseSummary: { placeId: updated.placeId, businessStatus: updated.businessStatus },
    };
  }

  const isGoogle = path.startsWith("/google/places/v1/") || path.startsWith("/venues/google/v1/");
  const isYelpRest = path.startsWith("/venues/yelp/v3/");
  const isYelpMcp = path === "/mcp/yelp";
  if (!isGoogle && !isYelpRest && !isYelpMcp) return null;

  const rl = ctx.chaos.checkRateLimit(ctx.state.sessionId, "venues", `venues:${req.method}`, path, nowMs, VENUES_RATE_LIMIT);
  const headers: Record<string, string> = {
    "x-ratelimit-limit": String(rl.result.limit),
    "x-ratelimit-remaining": String(rl.result.remaining),
    ...(rl.result.retryAfterSec > 0 ? { "retry-after": String(rl.result.retryAfterSec) } : {}),
  };
  const rateMeta = { limit: rl.result.limit, remaining: rl.result.remaining, resetAtSec: rl.result.resetAtSec };

  if (!rl.result.allowed) {
    return {
      service: "venues",
      response: jsonResponse({ error: { code: 429, message: "Venues API rate limit exceeded" } }, 429, headers),
      rateLimit: rateMeta,
      chaosApplied: rl.chaosRuleId,
    };
  }

  const vs = getVenuesTwinState(ctx.state);

  // ---- Google Places API (New) ----
  if (isGoogle) {
    const apiKeyHeader = req.headers.get("x-goog-api-key");
    if (apiKeyHeader !== null) {
      const cleanKey = apiKeyHeader.trim();
      if (!cleanKey || cleanKey === "invalid" || cleanKey === "bad_key" || cleanKey.startsWith("invalid_")) {
        return {
          service: "venues",
          response: jsonResponse(
            { error: { code: 403, message: "The request is missing a valid API key.", status: "PERMISSION_DENIED" } },
            403,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
    }
    const subPath = path.replace(/^\/(?:google\/places|venues\/google)\/v1/, "");

    if (req.method === "POST" && subPath === "/places:searchNearby") {
      const body = await parseJsonBody(req);
      const restriction = body.locationRestriction as { circle?: { center?: { latitude?: number; longitude?: number }; radius?: number } } | undefined;
      const lat = restriction?.circle?.center?.latitude;
      const lng = restriction?.circle?.center?.longitude;
      const radius =
        typeof restriction?.circle?.radius === "number" && Number.isFinite(restriction.circle.radius) && restriction.circle.radius > 0
          ? restriction.circle.radius
          : 10_000;
      const maxResults = Math.max(1, Math.min(20, Number(body.maxResultCount ?? 15) || 15));
      const includedTypes = Array.isArray(body.includedTypes)
        ? new Set(body.includedTypes.map((t) => String(t).toLowerCase()))
        : null;
      const excludedTypes = Array.isArray(body.excludedTypes)
        ? new Set(body.excludedTypes.map((t) => String(t).toLowerCase()))
        : null;
      const mask = parseFieldMask(req.headers.get("x-goog-fieldmask"), "places.");

      const centreValid = lat === undefined && lng === undefined
        || (typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng)
          && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180);
      const matched = [...vs.venuesByPlaceId.values()]
        .filter((v) => {
          if (!centreValid) return false;
          if (typeof lat === "number" && typeof lng === "number") {
            const dist = haversineMeters(lat, lng, v.lat, v.lng);
            if (dist > radius) return false;
          }
          if (includedTypes && includedTypes.size > 0) {
            if (!v.types.some((t) => includedTypes.has(t.toLowerCase()))) return false;
          }
          if (excludedTypes && excludedTypes.size > 0) {
            if (v.types.some((t) => excludedTypes.has(t.toLowerCase()))) return false;
          }
          return true;
        })
        .slice(0, maxResults)
        .map((v) => formatGooglePlacePayload(v, mask));

      return {
        service: "venues",
        response: jsonResponse({ places: matched }, 200, headers),
        requestSummary: { lat, lng, radius, maxResults },
        responseSummary: { count: matched.length },
        rateLimit: rateMeta,
      };
    }

    if (req.method === "POST" && subPath === "/places:searchText") {
      const body = await parseJsonBody(req);
      const query = strField(body, "textQuery").trim().toLowerCase();
      const bias = body.locationBias as { circle?: { center?: { latitude?: number; longitude?: number }; radius?: number } } | undefined;
      const lat = bias?.circle?.center?.latitude;
      const lng = bias?.circle?.center?.longitude;
      const radius =
        typeof bias?.circle?.radius === "number" && Number.isFinite(bias.circle.radius) && bias.circle.radius > 0
          ? bias.circle.radius
          : 25_000;
      const maxResults = Math.max(1, Math.min(20, Number(body.pageSize ?? body.maxResultCount ?? 15) || 15));
      const includedType = strField(body, "includedType").trim().toLowerCase();
      const mask = parseFieldMask(req.headers.get("x-goog-fieldmask"), "places.");

      const centreValid = lat === undefined && lng === undefined
        || (typeof lat === "number" && typeof lng === "number" && Number.isFinite(lat) && Number.isFinite(lng)
          && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180);
      const matched = [...vs.venuesByPlaceId.values()]
        .filter((v) => {
          if (!centreValid) return false;
          if (typeof lat === "number" && typeof lng === "number") {
            if (haversineMeters(lat, lng, v.lat, v.lng) > radius) return false;
          }
          if (includedType && !v.types.some((t) => t.toLowerCase() === includedType)) {
            return false;
          }
          if (query) {
            const hay = `${v.displayName} ${v.neighborhood} ${v.formattedAddress} ${v.city} ${v.types.join(" ")}`.toLowerCase();
            if (!query.split(/\s+/).some((tok) => tok && hay.includes(tok))) return false;
          }
          return true;
        })
        .slice(0, maxResults)
        .map((v) => formatGooglePlacePayload(v, mask));

      return {
        service: "venues",
        response: jsonResponse({ places: matched }, 200, headers),
        requestSummary: { textQuery: query, maxResults },
        responseSummary: { count: matched.length },
        rateLimit: rateMeta,
      };
    }

    const placeMatch = /^\/places\/([^/]+)$/.exec(subPath);
    if (req.method === "GET" && placeMatch) {
      const placeId = decodeURIComponent(placeMatch[1]!);
      const found = vs.venuesByPlaceId.get(placeId);
      if (!found) {
        return {
          service: "venues",
          response: jsonResponse({ error: { code: 404, message: `Place ${placeId} not found`, status: "NOT_FOUND" } }, 404, headers),
          rateLimit: rateMeta,
        };
      }
      const mask = parseFieldMask(req.headers.get("x-goog-fieldmask"));
      const payload = formatGooglePlacePayload(found, mask);
      return {
        service: "venues",
        response: jsonResponse(payload, 200, headers),
        requestSummary: { placeId, fieldMask: req.headers.get("x-goog-fieldmask") ?? "*" },
        responseSummary: { placeId, businessStatus: found.businessStatus, openNow: found.openNow },
        rateLimit: rateMeta,
      };
    }
  }

  // ---- Optional Yelp MCP Tiebreaker (`POST /mcp/yelp`) ----
  if (isYelpMcp && req.method === "POST") {
    const body = await parseJsonBody(req);
    const rpcId = body.id ?? 1;
    const method = strField(body, "method", "tools/call");
    const sessionIdHeader = req.headers.get("mcp-session-id") ?? `yelp-mcp-${ctx.state.sessionId}`;
    const mcpHeaders: Record<string, string> = {
      ...headers,
      "mcp-session-id": sessionIdHeader,
    };

    if (method === "notifications/initialized") {
      return {
        service: "venues",
        response: new Response(null, { status: 202, headers: { ...CORS_HEADERS, ...mcpHeaders } }),
        rateLimit: rateMeta,
      };
    }

    if (method === "initialize") {
      return {
        service: "venues",
        response: mcpResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              protocolVersion: "2025-03-26",
              serverInfo: { name: "yelp-mcp-twin", version: "1.0.0" },
              capabilities: { tools: {} },
            },
          },
          req,
          mcpHeaders,
        ),
        rateLimit: rateMeta,
      };
    }

    if (method === "tools/list") {
      return {
        service: "venues",
        response: mcpResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              tools: [
                {
                  name: "yelp_agent",
                  description: "Natural-language Yelp Fusion AI search & venue attribute lookup.",
                  inputSchema: {
                    type: "object",
                    properties: {
                      natural_language_query: { type: "string" },
                      user_latitude: { type: "number" },
                      user_longitude: { type: "number" },
                      chat_id: { type: "string" },
                    },
                    required: ["natural_language_query"],
                  },
                },
                {
                  name: "yelp_venue_tiebreak",
                  description: "Fetch ephemeral noise level and dietary tiebreak cues for a venue.",
                  inputSchema: {
                    type: "object",
                    properties: {
                      venueId: { type: "string" },
                      yelpId: { type: "string" },
                      name: { type: "string" },
                      city: { type: "string" },
                      neighborhood: { type: "string" },
                    },
                  },
                },
              ],
            },
          },
          req,
          mcpHeaders,
        ),
        rateLimit: rateMeta,
      };
    }

    if (method !== "tools/call") {
      return {
        service: "venues",
        response: mcpResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32601, message: `Method not found: ${method}` },
          },
          req,
          mcpHeaders,
        ),
        rateLimit: rateMeta,
      };
    }

    const params = (body.params as Record<string, unknown> | undefined) ?? {};
    const toolName = strField(params, "name", "yelp_venue_tiebreak");
    if (toolName !== "yelp_venue_tiebreak" && toolName !== "yelp_agent") {
      return {
        service: "venues",
        response: mcpResponse(
          {
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32602, message: `Unknown Yelp MCP tool: ${toolName}` },
          },
          req,
          mcpHeaders,
        ),
        rateLimit: rateMeta,
      };
    }

    const args = (params.arguments as Record<string, unknown> | undefined) ?? {};
    const yelpId = strField(args, "yelpId");
    const venueId = strField(args, "venueId");
    const name = strField(args, "name").toLowerCase();
    const nlQuery = (strField(args, "natural_language_query") || strField(args, "query")).toLowerCase();

    const found =
      (yelpId ? vs.venuesByYelpId.get(yelpId) : undefined) ??
      (venueId ? vs.venuesByPlaceId.get(venueId.replace(/^gplaces-/, "")) : undefined) ??
      (name ? [...vs.venuesByPlaceId.values()].find((v) => v.displayName.toLowerCase().includes(name)) : undefined) ??
      (nlQuery
        ? [...vs.venuesByPlaceId.values()].find(
            (v) =>
              nlQuery.includes(v.displayName.toLowerCase()) ||
              v.displayName.toLowerCase().includes(nlQuery) ||
              nlQuery.includes(v.neighborhood.toLowerCase()),
          )
        : undefined);

    const structuredContent = found
      ? {
          noiseLevel: found.noiseLevel,
          servesVegetarian: found.servesVegetarianFood,
          servesVegan: found.servesVegan,
          halalFriendly: found.halalFriendly,
          glutenFreeFriendly: found.glutenFreeFriendly,
          alcoholCentric: found.servesCocktails || found.types.includes("bar") || found.types.includes("wine_bar"),
          goodForGroups: found.goodForGroups,
          rating: found.rating,
          reviewCount: found.reviewCount,
          ...(toolName === "yelp_agent"
            ? {
                business: formatYelpBusiness(found, { includeHours: true }),
              }
            : {}),
        }
      : {
          noiseLevel: "conversational",
          servesVegetarian: true,
          servesVegan: false,
          halalFriendly: false,
          glutenFreeFriendly: false,
          alcoholCentric: false,
          goodForGroups: true,
          rating: 4.3,
          reviewCount: 120,
        };

    return {
      service: "venues",
      response: mcpResponse(
        {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            structuredContent,
            content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          },
        },
        req,
        mcpHeaders,
      ),
      requestSummary: { method, toolName, venueId, yelpId },
      responseSummary: { matched: Boolean(found), noiseLevel: structuredContent.noiseLevel },
      rateLimit: rateMeta,
    };
  }

  // ---- Yelp Fusion REST v3 ----
  if (isYelpRest) {
    const authHeader = req.headers.get("authorization");
    if (authHeader !== null) {
      const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!token || token === "invalid" || token === "bad_key" || token.startsWith("invalid_")) {
        return {
          service: "venues",
          response: jsonResponse(
            { error: { code: "UNAUTHORIZED_ACCESS_TOKEN", description: "The access token provided is not currently able to query this endpoint." } },
            401,
            headers,
          ),
          rateLimit: rateMeta,
        };
      }
    }

    const subPath = path.slice("/venues/yelp/v3".length);
    if (req.method === "GET" && subPath === "/businesses/search") {
      const latRaw = url.searchParams.get("latitude");
      const lngRaw = url.searchParams.get("longitude");
      const coordsPresent = (latRaw !== null && latRaw.trim() !== "") || (lngRaw !== null && lngRaw.trim() !== "");
      const hasCoords = coordsPresent && latRaw !== null && lngRaw !== null && latRaw.trim() !== "" && lngRaw.trim() !== ""
        && Number.isFinite(Number(latRaw)) && Number.isFinite(Number(lngRaw))
        && Number(latRaw) >= -90 && Number(latRaw) <= 90 && Number(lngRaw) >= -180 && Number(lngRaw) <= 180;
      const invalidCoords = coordsPresent && !hasCoords;
      const lat = hasCoords ? Number(latRaw) : NaN;
      const lng = hasCoords ? Number(lngRaw) : NaN;
      const radiusRaw = Number(url.searchParams.get("radius"));
      const radius = Number.isFinite(radiusRaw) && radiusRaw > 0 ? Math.min(40_000, radiusRaw) : 10_000;
      const limit = Math.max(1, Math.min(50, Number(url.searchParams.get("limit") ?? 20) || 20));
      const categoriesParam = url.searchParams.get("categories")?.trim();
      const categories = categoriesParam
        ? new Set(categoriesParam.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean))
        : null;
      const term = url.searchParams.get("term")?.trim().toLowerCase() ?? "";

      const matched = [...vs.venuesByYelpId.values()]
        .map((v) => ({
          venue: v,
          dist: hasCoords ? haversineMeters(lat, lng, v.lat, v.lng) : undefined,
        }))
        .filter(({ venue: v, dist }) => {
          if (invalidCoords) return false;
          if (dist !== undefined && dist > radius) return false;
          if (categories && categories.size > 0) {
            const aliases = new Set([
              ...v.yelpCategories.map((c) => c.alias.toLowerCase()),
              ...v.types.map((t) => t.toLowerCase()),
            ]);
            if (![...categories].some((cat) => aliases.has(cat))) return false;
          }
          if (term) {
            const hay = `${v.displayName} ${v.neighborhood} ${v.formattedAddress} ${v.yelpCategories.map((c) => c.title).join(" ")}`.toLowerCase();
            if (!hay.includes(term)) return false;
          }
          return true;
        })
        .slice(0, limit)
        .map(({ venue, dist }) => formatYelpBusiness(venue, { includeHours: false, distanceMeters: dist }));

      const centerLat = hasCoords ? lat : (matched[0]?.coordinates as { latitude: number } | undefined)?.latitude ?? 40.7284;
      const centerLng = hasCoords ? lng : (matched[0]?.coordinates as { longitude: number } | undefined)?.longitude ?? -74.0001;
      return {
        service: "venues",
        response: jsonResponse(
          {
            businesses: matched,
            total: matched.length,
            region: { center: { latitude: centerLat, longitude: centerLng } },
          },
          200,
          headers,
        ),
        responseSummary: { total: matched.length },
        rateLimit: rateMeta,
      };
    }

    const bizMatch = /^\/businesses\/([^/]+)$/.exec(subPath);
    if (req.method === "GET" && bizMatch) {
      const yelpId = decodeURIComponent(bizMatch[1]!);
      const found = vs.venuesByYelpId.get(yelpId);
      if (!found) {
        return {
          service: "venues",
          response: jsonResponse({ error: { code: "BUSINESS_NOT_FOUND", description: `Business ${yelpId} not found` } }, 404, headers),
          rateLimit: rateMeta,
        };
      }
      return {
        service: "venues",
        response: jsonResponse(formatYelpBusiness(found, { includeHours: true }), 200, headers),
        responseSummary: { yelpId, businessStatus: found.businessStatus },
        rateLimit: rateMeta,
      };
    }
  }

  return {
    service: "venues",
    response: jsonResponse({ error: `Unhandled venues route ${req.method} ${path}` }, 404, headers),
    rateLimit: rateMeta,
  };
}
