import { describe, expect, it } from "vitest";
import {
  ALL_SEED_VENUES,
  CITIES,
  CITY_IDS,
  CITY_TZ,
  cityTimezone,
  DRINKING_VALUE_NON_DRINKER_TOKENS,
  extractMemberRedLines,
  getAllSeedVenues,
  getCity,
  getCityIds,
  LAUNCH_CITIES,
  listCities,
  registerCity,
  resetRegisteredCities,
  resolveCity,
  seedVenuesForCity,
  timeZoneOf,
  unregisterCity,
  VENUE_RED_LINE_TAGS,
} from "../src/index.ts";

describe("core foundation: timeZoneOf and canonical red lines", () => {
  it("resolves all launch cities and dynamically registered cities safely", () => {
    for (const c of LAUNCH_CITIES) {
      expect(timeZoneOf(c)).toBe(CITY_TZ[c]);
    }
    expect(timeZoneOf("chicago")).toBe("America/Chicago");
    expect(timeZoneOf("miami")).toBe("America/New_York");
    expect(timeZoneOf("unknown_city")).toBe("America/New_York");

    try {
      registerCity({
        id: "london" as never,
        name: "London",
        shortName: "LDN",
        tz: "Europe/London",
        primaryMode: "transit",
        anchorZip: "EC1A",
        aliases: ["london"],
        center: { lat: 51.5074, lng: -0.1278 },
        dateMaxMinutes: 30,
        groupMaxMinutes: 40,
        kmPerMinute: 0.28,
        baseMinutes: 8,
        zones: [{ id: "central", name: "Central" }],
        barriers: [],
        neighborhoods: [],
        seedVenues: [],
      });
      expect(timeZoneOf("london")).toBe("Europe/London");
    } finally {
      unregisterCity("london");
    }
    expect(cityTimezone("london")).toBeUndefined();
    expect(timeZoneOf("london")).toBe("America/New_York");
  });

  it("unregisterCity and resetRegisteredCities cleanly restore CITIES, listCities, ALL_SEED_VENUES, and timezones", () => {
    const beforeVenueCount = ALL_SEED_VENUES.length;
    const beforeCityIds = [...CITY_IDS];
    const sampleVenue = {
      ...seedVenuesForCity("sf")[0]!,
      id: "den-unregister-coffee",
      city: "denver",
      neighborhood: "LoDo",
    };

    try {
      registerCity({
        id: "denver",
        name: "Denver",
        shortName: "DEN",
        tz: "America/Denver",
        primaryMode: "car",
        anchorZip: "80202",
        aliases: ["denver", "mile high"],
        center: { lat: 39.7392, lng: -104.9903 },
        dateMaxMinutes: 30,
        groupMaxMinutes: 40,
        kmPerMinute: 0.45,
        baseMinutes: 8,
        zones: [{ id: "core", name: "Core" }],
        neighborhoods: [{ name: "LoDo", zone: "core", lat: 39.7531, lng: -104.9994, aliases: ["lodo"], hubSupply: 8 }],
        barriers: [],
        seedVenues: [sampleVenue],
      });

      expect(getCity("denver")?.id).toBe("denver");
      expect((CITIES as Record<string, unknown>).denver).toBeDefined();
      expect(listCities().map(c => c.id)).toContain("denver");
      expect(getCityIds()).toContain("denver");
      expect(ALL_SEED_VENUES.length).toBe(beforeVenueCount + 1);
      expect(getAllSeedVenues().some(v => v.id === sampleVenue.id)).toBe(true);
      expect(resolveCity("LoDo")).toBe("denver");
      expect(cityTimezone("denver")).toBe("America/Denver");

      // Built-in launch cities cannot be unregistered
      for (const builtIn of CITY_IDS) {
        expect(unregisterCity(builtIn)).toBe(false);
        expect(getCity(builtIn)?.id).toBe(builtIn);
        expect(cityTimezone(builtIn)).toBe(CITY_TZ[builtIn]);
      }

      // Dynamic city unregisters cleanly
      expect(unregisterCity("Denver")).toBe(true);
      expect(unregisterCity("denver")).toBe(false);
      expect(getCity("denver")).toBeUndefined();
      expect("denver" in CITIES).toBe(false);
      expect(Object.keys(CITIES)).toEqual(beforeCityIds);
      expect(listCities().map(c => c.id)).toEqual(beforeCityIds);
      expect(getCityIds()).toEqual(beforeCityIds);
      expect(ALL_SEED_VENUES.length).toBe(beforeVenueCount);
      expect(getAllSeedVenues().some(v => v.id === sampleVenue.id)).toBe(false);
      expect(resolveCity("denver")).toBeUndefined();
      expect(resolveCity("LoDo")).toBeUndefined();
      expect(cityTimezone("denver")).toBeUndefined();
      expect(timeZoneOf("denver")).toBe("America/New_York");

      // resetRegisteredCities removes dynamic cities and restores overridden launch cities
      const origSf = getCity("sf")!;
      registerCity({ ...origSf, name: "SF Override", tz: "UTC" });
      registerCity({
        id: "boston",
        name: "Boston",
        shortName: "BOS",
        tz: "America/New_York",
        primaryMode: "transit",
        anchorZip: "02108",
        aliases: ["boston"],
        center: { lat: 42.3601, lng: -71.0589 },
        dateMaxMinutes: 30,
        groupMaxMinutes: 40,
        kmPerMinute: 0.3,
        baseMinutes: 8,
        zones: [{ id: "core", name: "Core" }],
        neighborhoods: [],
        barriers: [],
        seedVenues: [],
      });
      resetRegisteredCities();
      expect(getCity("boston")).toBeUndefined();
      expect("boston" in CITIES).toBe(false);
      expect(cityTimezone("boston")).toBeUndefined();
      expect(getCity("sf")?.name).toBe(origSf.name);
      expect(cityTimezone("sf")).toBe(CITY_TZ.sf);
      expect(listCities().map(c => c.id)).toEqual(beforeCityIds);
      expect(ALL_SEED_VENUES.length).toBe(beforeVenueCount);
    } finally {
      resetRegisteredCities();
    }
  });

  it("distinguishes strictSober vs nonDrinker vs alcoholOptional and covers all 13 red-line tags", () => {
    expect(VENUE_RED_LINE_TAGS).toHaveLength(13);

    const sober = extractMemberRedLines([{ tags: ["strict_sober"], value: "" }]);
    expect(sober.strictSober).toBe(true);
    expect(sober.nonDrinker).toBe(true);
    expect(sober.alcoholOptional).toBe(true);
    expect(sober.hasVenueRedLines).toBe(true);

    const nonDrinker = extractMemberRedLines([{ tags: ["slop:drinking:never"], value: "" }]);
    expect(nonDrinker.strictSober).toBe(false);
    expect(nonDrinker.nonDrinker).toBe(true);
    expect(nonDrinker.alcoholOptional).toBe(true);

    const opt = extractMemberRedLines([{ tags: ["alcohol_optional"], value: "" }]);
    expect(opt.strictSober).toBe(false);
    expect(opt.nonDrinker).toBe(false);
    expect(opt.alcoholOptional).toBe(true);

    const dietary = extractMemberRedLines([
      { tags: ["pref:halal", "kosher", "celiac", "nut_allergy", "wheelchair", "low_noise", "daytime_only", "women_only", "all_ages"], value: "" },
    ]);
    expect(dietary.halal).toBe(true);
    expect(dietary.kosher).toBe(true);
    expect(dietary.glutenFree).toBe(true);
    expect(dietary.severeAllergen).toBe(true);
    expect(dietary.wheelchairNeeded).toBe(true);
    expect(dietary.lowWalking).toBe(true);
    expect(dietary.lowNoiseRequired).toBe(true);
    expect(dietary.daytimeOnly).toBe(true);
    expect(dietary.womenOnly).toBe(true);
    expect(dietary.allAgesOnly).toBe(true);

    const clean = extractMemberRedLines([{ tags: ["coffee", "books"], value: "likes cafes" }]);
    expect(clean.hasVenueRedLines).toBe(false);

    const unrelatedNeverNone = extractMemberRedLines([
      { tags: ["slop:smoking:never", "slop:has_kids:none", "slop:wants_kids:never"], value: "none" },
    ]);
    expect(unrelatedNeverNone.strictSober).toBe(false);
    expect(unrelatedNeverNone.nonDrinker).toBe(false);
    expect(unrelatedNeverNone.alcoholOptional).toBe(false);
    expect(unrelatedNeverNone.hasVenueRedLines).toBe(false);

    const qualifiedDrink = extractMemberRedLines([
      { tags: ["drinking:none", "slop:dealbreaker:heavy_drinker"], value: "" },
    ]);
    expect(qualifiedDrink.strictSober).toBe(false);
    expect(qualifiedDrink.nonDrinker).toBe(true);
    expect(DRINKING_VALUE_NON_DRINKER_TOKENS.has("never")).toBe(true);
    expect(DRINKING_VALUE_NON_DRINKER_TOKENS.has("none")).toBe(true);
  });

  it("reads canonical no_smoking and dating-prefixed legacy tokens as red lines", () => {
    for (const tag of ["no_smoking", "lifestyle:no_smoking", "dating:dealbreaker:smoker"]) {
      const lines = extractMemberRedLines([{ tags: [tag], value: "" }]);
      expect(lines.smokeFree).toBe(true);
      expect(lines.hasVenueRedLines).toBe(true);
    }
    for (const tag of ["dating:drinking:never", "dating:drinking:none"]) {
      const lines = extractMemberRedLines([{ tags: [tag], value: "" }]);
      expect(lines.nonDrinker).toBe(true);
      expect(lines.alcoholOptional).toBe(true);
      expect(lines.hasVenueRedLines).toBe(true);
    }
  });
});
