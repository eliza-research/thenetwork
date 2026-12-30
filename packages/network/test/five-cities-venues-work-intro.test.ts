import { describe, expect, test } from "vitest";
import {
  ALL_SEED_VENUES,
  CITY_TZ,
  DAY,
  HOUR,
  LAUNCH_CITIES,
  MINUTE,
  computeFollowupTimestamp,
  estimateTravelMinutes,
  evaluateFollowupSend,
  fromLocal,
  localParts,
  type City,
  type VenueRecord,
} from "@thenetwork/core";
import {
  friendshipKit,
  plans,
  planFirstDate,
  LOVE_ENGINE_CONFIG,
  CAREER_ENGINE_CONFIG,
  type LoveProfile,
} from "@thenetwork/engine";
import { extractLoveProfile } from "../../engine/src/packs/love/extract.ts";
import { SIM_HOME_ZIPS, ZIPS } from "../../engine/src/packs/love/zips.ts";
import { isValidWorkVideoLink } from "../src/network.ts";
import { fetchMediaCapped } from "../service/photoIntake.ts";
import {
  MeetupCoordinator,
  VenueManager,
  feedbackOf,
  meetingSpot,
  nearbyVenues,
  parseArrivalText,
  planVenuesForCity,
  sanitizeArrivalCue,
  whenPhrase,
  type ExternalVenueProvider,
  type MeetupCoordHost,
} from "../src/index.ts";
import { cofounderConsentMarker } from "../../core/src/generated/cofounderDispatch.ts";
import { networkTextCanProduceInboxItem } from "../../core/src/generated/notificationAcknowledgement.ts";
import { cofounderIntentObjective } from "../../core/src/generated/cofounderIntent.ts";
import { parsePosting, postingFacts, postingFromFacts } from "../src/jobs.ts";
import { localDateParts, tzForCity } from "../src/outreach.ts";
import { appWiring, loveVenue } from "../service/packs.ts";
import { CONVERSATION_CITIES } from "../service/service.ts";
import { Mini, START } from "./mini.ts";

describe("five-city engine and network support", () => {
  test("all five launch cities are wired across service, packs, timezones, and zips", () => {
    expect([...CONVERSATION_CITIES]).toEqual([...LAUNCH_CITIES]);
    expect(LOVE_ENGINE_CONFIG.cities).toEqual([...LAUNCH_CITIES]);
    expect(CAREER_ENGINE_CONFIG.cities).toEqual([...LAUNCH_CITIES]);
    expect(SIM_HOME_ZIPS.slice(0, 5)).toEqual(["94102", "94103", "94107", "94109", "94110"]);
    expect(ZIPS.find(z => z.zip === "60607")?.market).toBe("chicago");
    expect(ZIPS.find(z => z.zip === "33131")?.market).toBe("miami");

    for (const city of LAUNCH_CITIES) {
      expect(tzForCity(city)).toBe(CITY_TZ[city]);
      const wiring = appWiring("love", city);
      expect(wiring.pack?.id).toBe("love");
      expect(planVenuesForCity(city).length).toBeGreaterThan(0);
      expect(friendshipKit.cityNeighborhoods(city).length).toBeGreaterThan(0);
      expect(friendshipKit.cityVenues(city, plans.ACTIVITIES).length).toBeGreaterThan(0);
    }
  });

  test("Chicago and Miami love extraction, non-drinker date planning, and venues", () => {
    const chi = extractLoveProfile(["I live in West Loop, zip 60607, I don't drink, looking for women."]);
    expect(chi.location?.value.zip).toBe("60607");
    expect(chi.values?.drinking?.value).toBe("never");

    const mia = extractLoveProfile(["I'm in Brickell 33131, Miami, into coffee and running."]);
    expect(mia.location?.value.zip).toBe("33131");

    const emptyHist = {
      yes: 0, no: 0, silent: 0, dates: 0, noShows: 0, backouts: 0, negativeFrom: 0, contextualBlocks: 0,
      attendedSlots: [], rated: [], ratedSelf: [], ratedBody: [],
    };
    const nonDrinkerA: LoveProfile = {
      id: "a",
      age: 29,
      adult: true,
      optedIn: true,
      paused: false,
      zip: "60607",
      homeMarket: "chicago",
      cell: { id: "60607", lat: 41.885, lon: -87.647 },
      zipUnknown: false,
      is: "woman",
      seeks: ["man"],
      shownTo: ["man"],
      ageRange: [25, 36],
      maxMiles: 10,
      goal: "long_term",
      values: { drinking: "never", smoking: "never" },
      dealbreakers: [],
      interests: ["coffee", "food"],
      shareableInterests: ["coffee"],
      activities: ["coffee", "drinks"],
      free: ["thu_eve", "sat_day"],
      wantsBody: [],
      safety: [],
      verification: ["verify:age:pass", "verify:liveness:pass"],
      silentAsks: [],
      openAsks: [],
      askCounts: {},
      visiting: [],
      interestFacet: new Map(),
      history: emptyHist,
    };
    const drinkerB: LoveProfile = {
      ...nonDrinkerA,
      id: "b",
      is: "man",
      seeks: ["woman"],
      shownTo: ["woman"],
      values: { drinking: "often", smoking: "never" },
    };
    const datePlan = planFirstDate(nonDrinkerA, drinkerB, ["chicago"]);
    expect(datePlan).not.toBeNull();
    expect(datePlan!.activity).not.toBe("drinks");
    expect(datePlan!.venue).not.toContain("bar");

    const vChi = loveVenue([{ lat: 41.885, lon: -87.647 }], "drinks", Date.UTC(2026, 9, 8, 23), "chicago", { nonDrinker: true });
    expect(vChi).toBeDefined();
    expect(vChi?.timeZone).toBe(CITY_TZ.chicago);
    const vRec = ALL_SEED_VENUES.find(v => v.id === vChi?.id);
    expect(vRec?.isBarOnly).toBe(false);
    expect(vRec?.alcoholOptional).toBe(true);
  });

  test("career postings preserve city across all five markets", () => {
    const parsed = parsePosting("We're hiring a product designer, level 2, 2 openings, $110k-$140k, hybrid in West Loop, Chicago. Must have Figma level 2");
    expect(parsed.city).toBe("chicago");
    const facts = postingFacts({
      id: "p-chi-1",
      managerId: "hm1",
      title: "product designer",
      family: "designer",
      seniority: 2,
      openings: 2,
      payMin: 110,
      payMax: 140,
      mode: "hybrid",
      city: "chicago",
      area: "West Loop",
      must: [{ skill: "figma", level: 2 }],
      nice: [],
      sponsors: false,
      status: "active",
      createdAt: START,
      updatedAt: START,
    });
    const restored = postingFromFacts(facts.intent, facts.facets);
    expect(restored.city).toBe("chicago");
  });

  test("whenPhrase and localDateParts honor the member city timezone", () => {
    // 2026-10-08 23:30 UTC is 19:30 EDT (NYC) and 16:30 PDT (LA) and 18:30 CDT (Chicago)
    const ts = Date.UTC(2026, 9, 8, 23, 30);
    expect(localDateParts(ts, CITY_TZ.nyc).hour).toBe(19.5);
    expect(localDateParts(ts, CITY_TZ.miami).hour).toBe(19.5);
    expect(localDateParts(ts, CITY_TZ.chicago).hour).toBe(18.5);
    expect(localDateParts(ts, CITY_TZ.la).hour).toBe(16.5);
    expect(localDateParts(ts, CITY_TZ.sf).hour).toBe(16.5);
    expect(whenPhrase(ts, CITY_TZ.la)).toMatch(/4:30\s*pm/i);
    expect(whenPhrase(ts, CITY_TZ.nyc)).toMatch(/7:30\s*pm/i);
  });

  test("travel time includes the Bay Bridge, 405 and East River penalties in both directions", () => {
    for (const [city, from, to, base, penalty] of [
      ["sf", "Mission District", "Oakland / Temescal", 71, 25],
      ["la", "Santa Monica", "Silver Lake", 62, 20],
      ["nyc", "Williamsburg", "West Village", 24, 10],
    ] as const) {
      expect(estimateTravelMinutes(city, from, to)).toBe(base + penalty);
      expect(estimateTravelMinutes(city, to, from)).toBe(base + penalty);
    }
  });

  test("mounted Chicago network uses Chicago venues and city metadata", async () => {
    const w = new Mini([], { city: "chicago", engine: { cities: ["chicago"] } });
    for (const [id, name, area] of [["c1", "Maya Lin", "West Loop"], ["c2", "Owen Park", "River North"]] as const) {
      w.members.push({
        id,
        name,
        homeCity: "chicago",
        state: "normal",
        joinedAt: w.clock.now(),
        age: 29,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["social", "hobby", "events"],
          quietHours: [22, 8],
          romanceOptIn: false,
          formats: ["one_to_one", "small_group", "event"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "chicago", type: "home", areas: [area] });
    }
    await w.onboard("c1", "c2");
    expect(w.net.inCity("c1", w.clock.now(), w.clock.now() + DAY, "chicago")).toBe(true);
    const spot = meetingSpot(["West Loop", "River North"], "social", ["coffee"], false, "chicago");
    expect(spot).toBeDefined();
    expect(ALL_SEED_VENUES.some(v => v.id === spot!.venue.id && v.city === "chicago")).toBe(true);
    const near = nearbyVenues("West Loop", ["coffee"], 2, new Set(), "chicago", true);
    expect(near.length).toBeGreaterThan(0);
    expect(near.every(v => v.allAges)).toBe(true);
  });
});

describe("VenueManager intelligence", () => {
  const mPrefs = (
    memberId: string,
    opts: { age?: number; drinksAlcohol?: boolean; maxBudgetTier?: 1 | 2 | 3 | 4; visitedVenueIds?: string[]; rejectedVenueIds?: string[] } = {},
  ) => ({
    memberId,
    age: opts.age ?? 29,
    drinksAlcohol: opts.drinksAlcohol ?? true,
    vegetarian: false,
    vegan: false,
    wheelchairNeeded: false,
    maxBudgetTier: opts.maxBudgetTier ?? (4 as const),
    visitedVenueIds: opts.visitedVenueIds ?? [],
    rejectedVenueIds: opts.rejectedVenueIds ?? [],
  });

  test("seeds all 5 cities, enforces history/non-drinker/budget/teen rules, and persists state", () => {
    const vm = new VenueManager();
    for (const city of LAUNCH_CITIES) {
      expect(vm.listVenues(city).length).toBeGreaterThanOrEqual(15);
    }

    // 2026-10-08 12:00 local daytime slot (19:00 UTC = 12:00 PDT / 14:00 CDT / 15:00 EDT)
    const daytimeMs = Date.UTC(2026, 9, 8, 19, 0);

    // Never pick a bar for a non-drinker
    const nd = vm.pickForMatch({
      city: "sf",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: ["Mission", "Hayes Valley"],
      members: [mPrefs("m1", { drinksAlcohol: false }), mPrefs("m2", { drinksAlcohol: true })],
    }, START);
    expect(nd.primary).toBeDefined();
    expect(nd.primary?.venue.isBarOnly).toBe(false);
    expect(nd.primary?.venue.alcoholOptional).toBe(true);
    expect(nd.backup?.venue.id).not.toBe(nd.primary?.venue.id);

    // Respect lowest budget tier in the group
    const budget = vm.pickForMatch({
      city: "la",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: ["Silver Lake", "Echo Park"],
      members: [mPrefs("m1", { maxBudgetTier: 1 }), mPrefs("m2", { maxBudgetTier: 4 })],
    }, START);
    expect(budget.primary).toBeDefined();
    expect(budget.primary!.venue.priceTier).toBeLessThanOrEqual(1);

    // Teen friend plans use all-ages public venues only
    const teen = vm.pickForMatch({
      city: "miami",
      mode: "group",
      app: "friendship",
      teenFriendAllowed: true,
      startMs: daytimeMs,
      memberAreas: ["Brickell", "Wynwood"],
      members: [mPrefs("t1", { age: 16, drinksAlcohol: false }), mPrefs("t2", { age: 17, drinksAlcohol: false })],
    }, START);
    expect(teen.primary).toBeDefined();
    expect(teen.primary!.venue.ageMin).toBe(0);
    expect(teen.primary!.venue.public).toBe(true);
    expect(teen.primary!.venue.isBarOnly).toBe(false);

    // Never pick visited or rejected venues
    const firstId = nd.primary!.venue.id;
    vm.recordVisit("m1", firstId);
    const second = vm.pickForMatch({
      city: "sf",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: ["Mission", "Hayes Valley"],
      members: [mPrefs("m1", { drinksAlcohol: false }), mPrefs("m2", { drinksAlcohol: true })],
    }, START);
    expect(second.primary?.venue.id).not.toBe(firstId);

    const secondId = second.primary!.venue.id;
    vm.recordRejection("m2", secondId);
    const third = vm.pickForMatch({
      city: "sf",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: ["Mission", "Hayes Valley"],
      members: [mPrefs("m1", { drinksAlcohol: false }), mPrefs("m2", { drinksAlcohol: true })],
    }, START);
    expect(third.primary?.venue.id).not.toBe(firstId);
    expect(third.primary?.venue.id).not.toBe(secondId);

    // Immediate quarantine on closure report + persistence across export/import
    const targetId = third.primary!.venue.id;
    vm.quarantineVenue(targetId, "m1", START);
    expect(vm.getVenue(targetId)?.status).toBe("suspect_closed");
    const afterQuarantine = vm.pickForMatch({
      city: "sf",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: ["Mission", "Hayes Valley"],
      members: [mPrefs("m1", { drinksAlcohol: false }), mPrefs("m2", { drinksAlcohol: true })],
    }, START);
    expect(afterQuarantine.primary?.venue.id).not.toBe(targetId);

    // Organic mention grows the catalog
    const added = vm.recordOrganicMention("sf", "Tartine Manufactory", "Mission");
    expect(added.source).toBe("listing");
    expect(vm.getVenue(added.id)?.name).toBe("Tartine Manufactory");

    const restored = new VenueManager();
    restored.importState(vm.exportState());
    expect(restored.getVenue(targetId)?.status).toBe("suspect_closed");
    expect(restored.getVenue(added.id)?.name).toBe("Tartine Manufactory");
    expect(restored.excludedIdsFor(["m1", "m2"]).has(firstId)).toBe(true);
    expect(restored.excludedIdsFor(["m1", "m2"]).has(secondId)).toBe(true);
  });

  test.each(["new", "restored"] as const)(
    "a %s venue mention stays out of recommendations until independently verified",
    origin => {
      const at = Date.UTC(2026, 9, 8, 19);
      const namedVenue = feedbackOf("We showed up and the place was closed, so we went to Community Coffee instead.")
        .venue?.mentionedVenue;
      if (!namedVenue) throw new Error("The feedback did not name an alternate venue");
      const vm = new VenueManager({ seedVenues: [] });
      const mentioned = vm.recordOrganicMention("sf", namedVenue, "Mission");
      const hours = [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 8 * 60, closeMin: 22 * 60 }));
      const verified: VenueRecord = {
        ...mentioned, id: "fixture-verified-cafe", source: "curated", hours, lastVerifiedAt: at,
        wheelchairAccessible: true, alcoholOptional: true, servesVegetarian: true, servesVegan: true,
        walkInGroupCapacity: 6, separateChecks: true,
      };
      if (origin === "restored") {
        vm.importState({
          ...vm.exportState(),
          venues: [{ ...verified, id: mentioned.id, source: "listing" }],
        });
      }
      const picks = (strictPreferences: boolean) => vm.pickForMatch({
        city: "sf", mode: "solo", app: "friendship", startMs: at, memberAreas: ["Mission"],
        members: [{
          ...mPrefs("m1"), drinksAlcohol: !strictPreferences, vegetarian: strictPreferences,
          vegan: strictPreferences, wheelchairNeeded: strictPreferences,
        }],
      }, at).candidates.map(candidate => candidate.venue.id);
      expect(vm.getVenue(mentioned.id)?.name).toBe(namedVenue);
      expect(picks(false)).toEqual([]);
      expect(picks(true)).toEqual([]);
      vm.upsertVenue(verified);
      expect(picks(false)).toEqual([verified.id]);
      expect(picks(true)).toEqual([verified.id]);
    },
  );

  test("teen venue ranking requires the all-ages mark from spec/friendIntroAge.md", () => {
    const at = Date.UTC(2026, 9, 8, 19);
    const vm = new VenueManager({ seedVenues: [] });
    const hours = [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 8 * 60, closeMin: 22 * 60 }));
    const mentioned = vm.recordOrganicMention("sf", "Fixture Coffee", "Mission");
    const unmarked: VenueRecord = {
      ...mentioned, id: "unmarked-fixture-coffee", source: "curated", hours, lastVerifiedAt: at,
      alcoholOptional: true, walkInGroupCapacity: 6, separateChecks: true, allAges: false,
    };
    const verified: VenueRecord = { ...unmarked, id: "verified-fixture-coffee", allAges: true };
    vm.upsertVenue(unmarked);
    vm.upsertVenue(verified);
    const rank = (age: number, teenFriendAllowed: boolean) => vm.pickForMatch({
      city: "sf", mode: "love", app: "friendship", startMs: at, memberAreas: ["Mission"],
      members: [mPrefs("a", { age, drinksAlcohol: false }), mPrefs("b", { age, drinksAlcohol: false })],
      teenFriendAllowed,
    }, at).candidates.map(candidate => candidate.venue.id);
    expect(rank(29, false)).toEqual(expect.arrayContaining([unmarked.id, verified.id]));
    expect(rank(16, true)).toEqual([verified.id]);
  });

  test("obeys shouldFetchExternalVenues cutoff and pre-recommendation open check", async () => {
    let discoverCalls = 0;
    let statusCalls = 0;
    const daytimeMs = Date.UTC(2026, 9, 8, 19, 0);
    const provider: ExternalVenueProvider = {
      async search(city, area) {
        discoverCalls++;
        const template = ALL_SEED_VENUES.find(v => v.city === city && !v.isBarOnly)!;
        const synthetic: VenueRecord = {
          ...template,
          id: `ext-${city}-1`,
          name: "External Garden Cafe",
          neighborhood: area || template.neighborhood,
          source: "google_places",
          lastVerifiedAt: START,
        };
        return [synthetic];
      },
      async checkOpen(venue) {
        statusCalls++;
        return venue.id.endsWith("cafe") ? "ProviderPermanentClosed" : "ProviderOpen";
      },
    };

    const vm = new VenueManager({ provider });
    // >= 10 local venues qualify in NYC -> ZERO external search calls
    const plenty = await vm.pickForMatchAsync({
      city: "nyc",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: ["East Village", "SoHo"],
      members: [mPrefs("u1"), mPrefs("u2")],
    }, START + 10 * DAY);
    expect(discoverCalls).toBe(0);
    expect(statusCalls).toBeGreaterThan(0);
    expect(plenty.primary).toBeDefined();

    // Mark most local venues visited so < 10 qualify -> external search IS called
    const allNyc = vm.listVenues("nyc").map(v => v.id);
    const excludeMost = allNyc.slice(0, allNyc.length - 3);
    const scarce = await vm.pickForMatchAsync({
      city: "nyc",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: ["East Village", "SoHo"],
      members: [mPrefs("u1", { visitedVenueIds: excludeMost }), mPrefs("u2")],
    }, START + 10 * DAY);
    expect(discoverCalls).toBe(1);
    expect(scarce.primary).toBeDefined();
  });

  test("preserves quarantine across stale open checks and external discovery (spec/venueSelection.md)", async () => {
    const daytimeMs = Date.UTC(2026, 9, 8, 19, 0);
    const checkNow = START + 10 * DAY;
    let resolveGate!: (value: "operational") => void;
    const gate = new Promise<"operational">(resolve => { resolveGate = resolve; });
    let resolveStarted!: (value: string) => void;
    const started = new Promise<string>(resolve => { resolveStarted = resolve; });
    let checkedOnce = false;

    const provider: ExternalVenueProvider = {
      async search(city) {
        const seed = ALL_SEED_VENUES.find(v => v.city === city && v.public === true)!;
        return [{ ...seed, status: "active", closureReports: 0, quarantinedUntil: undefined }];
      },
      async checkOpen(venue) {
        if (!checkedOnce) {
          checkedOnce = true;
          resolveStarted(venue.id);
          return gate;
        }
        return "operational";
      },
    };

    const vm = new VenueManager({ provider });
    const req = {
      city: "nyc" as const,
      mode: "love" as const,
      startMs: daytimeMs,
      memberAreas: ["East Village", "SoHo"],
      members: [mPrefs("u1"), mPrefs("u2")],
    };

    const pendingPick = vm.pickForMatchAsync(req, checkNow);
    const quarantinedId = await started;
    const quarantined = vm.quarantineVenue(quarantinedId, "u1", checkNow + 1_000, "closed_permanent");
    expect(quarantined?.status).toBe("closed_permanent");
    expect(quarantined?.closureReports).toBeGreaterThan(0);

    resolveGate("operational");
    const pick = await pendingPick;
    const afterCheck = vm.getVenue(quarantinedId);
    expect(afterCheck?.status).toBe("closed_permanent");
    expect(afterCheck?.closureReports).toBe(quarantined?.closureReports);
    expect(pick.primary?.venue.id).not.toBe(quarantinedId);
    expect(pick.backup?.venue.id).not.toBe(quarantinedId);
    expect(pick.candidates.some(c => c.venue.id === quarantinedId)).toBe(false);

    // Upserting an older active copy (e.g. from external discovery) must also preserve quarantine.
    const staleActiveCopy: VenueRecord = {
      ...afterCheck!,
      status: "active",
      closureReports: 0,
      quarantinedUntil: undefined,
    };
    vm.upsertVenue(staleActiveCopy);
    const afterDiscovery = vm.getVenue(quarantinedId);
    expect(afterDiscovery?.status).toBe("closed_permanent");
    expect(afterDiscovery?.closureReports).toBe(quarantined?.closureReports);
  });

  test("external discovery does not resurrect a quarantined venue during pickForMatchAsync", async () => {
    const daytimeMs = Date.UTC(2026, 9, 8, 19, 0);
    const checkNow = START + 10 * DAY;
    const seed = ALL_SEED_VENUES.find(v => v.city === "nyc" && !v.isBarOnly)!;
    const vm = new VenueManager({
      seedVenues: [seed],
      provider: {
        async search() {
          return [{ ...seed, status: "active", closureReports: 0, quarantinedUntil: undefined }];
        },
        async checkOpen() {
          return "operational";
        },
      },
    });
    const q = vm.quarantineVenue(seed.id, "u1", checkNow, "closed_permanent");
    expect(q?.status).toBe("closed_permanent");
    const pick = await vm.pickForMatchAsync({
      city: "nyc",
      mode: "love",
      startMs: daytimeMs,
      memberAreas: [seed.neighborhood],
      members: [mPrefs("u1"), mPrefs("u2")],
    }, checkNow);
    expect(vm.getVenue(seed.id)?.status).toBe("closed_permanent");
    expect(pick.primary).toBeUndefined();
  });
});

describe("feedback extraction and follow-up scheduling", () => {
  test("feedbackOf extracts venue issues, closure, sentiment, organic mention, and notInterested", () => {
    const closed = feedbackOf("We showed up and the place was permanently closed, so we went to Sightglass Coffee instead.");
    expect(closed.venue?.venueClosed).toBe(true);
    expect(closed.venue?.mentionedVenue).toBe("Sightglass Coffee");

    const loud = feedbackOf("Great person, though the spot was way too loud and way too expensive. Not interested in going back.");
    expect(loud.venue?.venueIssues).toContain("too_loud");
    expect(loud.venue?.venueIssues).toContain("too_expensive");
    expect(loud.notInterested).toBe(true);

    const goodSpot = feedbackOf("Awesome hangout! Loved the venue and great vibe.");
    expect(goodSpot.venue?.venueSentiment).toBe("liked");
  });

  test("computeFollowupTimestamp defers evening events to next morning and evaluateFollowupSend enforces caps", () => {
    // 2026-10-08 15:00 NYC (19:00 UTC) -> same-day +2h = 17:00 NYC
    const dayEnd = Date.UTC(2026, 9, 8, 19, 0);
    const daySched = computeFollowupTimestamp(dayEnd, CITY_TZ.nyc);
    expect(daySched.nextDay).toBe(false);
    expect(daySched.localHour).toBe(17);

    // 2026-10-08 20:00 Chicago (01:00 UTC next day) -> defers to next morning 09:00 Chicago
    const eveEnd = Date.UTC(2026, 9, 9, 1, 0);
    const eveSched = computeFollowupTimestamp(eveEnd, CITY_TZ.chicago);
    expect(eveSched.nextDay).toBe(true);
    expect(eveSched.localHour).toBe(9);

    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: false, dailyProactiveCount: 2, remindersSent: 0 })).toBe(true);
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: false, dailyProactiveCount: 3, remindersSent: 0 })).toBe(false);
    expect(evaluateFollowupSend({ optedOut: false, isQuietHours: true, dailyProactiveCount: 0, remindersSent: 0 })).toBe(false);
  });
});

describe("MeetupCoordinator on-site arrival and safety", () => {
  function makeHost(
    parties: Record<string, { firstName: string; lastName?: string; age?: number; optedOut?: boolean; birthKey?: number; teenReady?: boolean }>,
    backupVenueForPivot?: MeetupCoordHost["backupVenueForPivot"],
    sendResult: (to: string) => "sent" | "deferred" = () => "sent",
  ) {
    const vm = new VenueManager();
    const sent: { to: string; body: string; kind: string }[] = [];
    const host: MeetupCoordHost = {
      venues: vm,
      backupVenueForPivot,
      ratesPhotos: false,
      party: (_meetupId, id) => {
        const p = parties[id];
        return p ? {
          id,
          firstName: p.firstName,
          lastName: p.lastName,
          age: p.age,
          optedOut: !!p.optedOut,
          confirmed: true,
          ...(p.birthKey !== undefined ? { birthKey: p.birthKey } : {}),
          ...(p.teenReady !== undefined ? { teenReady: p.teenReady } : {}),
        } : undefined;
      },
      blocked: () => false,
      privateFacts: () => ({ forbidden: [{ text: "SECRET_CANARY", owner: "a" }], canaries: ["SECRET_CANARY"] }),
      send: (to, body, opts) => {
        const result = sendResult(to);
        if (result === "sent") sent.push({ to, body, kind: opts.kind });
        return result;
      },
    };
    return { vm, sent, coord: new MeetupCoordinator(host) };
  }

  test("a teen pre-brief held by quiet hours goes out before the start", () => {
    const at = Date.UTC(2026, 9, 8, 19);
    const venue = ALL_SEED_VENUES.find(item => item.city === "nyc" && item.allAges === true)!;
    let quiet = true;
    const { sent, coord } = makeHost({
      a: { firstName: "Ari", age: 16, teenReady: true, birthKey: 20100115 },
      b: { firstName: "Bren", age: 17, teenReady: true, birthKey: 20090115 },
    }, undefined, to => quiet && to === "a" ? "deferred" : "sent");
    coord.registerMeetup({
      meetupId: "fixture-teen-brief", app: "friendship", city: "nyc", startMs: at,
      participants: ["a", "b"], primaryVenueId: venue.id,
    });
    coord.tick(at - 85 * MINUTE);
    coord.tick(at - 60 * MINUTE);
    quiet = false;
    coord.tick(at - 10 * MINUTE);
    coord.tick(at - 5 * MINUTE);
    expect(sent.filter(send => send.kind === "pre_brief").map(send => send.to)).toEqual(["b", "a"]);
  });

  test.each([
    { name: "unmarked venue", allAges: undefined, ageMin: 0, isAlcoholCentric: false, catalog: "local", teenReady: true, handled: true, allowed: false },
    { name: "audited venue", allAges: true, ageMin: 0, isAlcoholCentric: false, catalog: "local", teenReady: true, handled: true, allowed: true },
    { name: "audited venue at the teen threshold", allAges: true, ageMin: 13, isAlcoholCentric: false, catalog: "local", teenReady: true, handled: true, allowed: true },
    { name: "adult venue with a conflicting mark", allAges: true, ageMin: 0, isAlcoholCentric: true, catalog: "local", teenReady: true, handled: true, allowed: false },
    { name: "withdrawn catalog venue", allAges: true, ageMin: 0, isAlcoholCentric: false, catalog: "withdrawn", teenReady: true, handled: true, allowed: false },
    { name: "current catalog venue", allAges: true, ageMin: 0, isAlcoholCentric: false, catalog: "present", teenReady: true, handled: true, allowed: true },
    { name: "unready teens rejected", allAges: true, ageMin: 0, isAlcoholCentric: false, catalog: "local", teenReady: false, handled: false, allowed: false },
  ])("teen meetup closure checks backup eligibility ($name)", ({ allowed, catalog, allAges, ageMin, isAlcoholCentric, teenReady, handled }) => {
    const at = Date.UTC(2026, 9, 8, 19);
    const primary = ALL_SEED_VENUES.find(venue => venue.city === "nyc" && venue.allAges === true)!;
    const backup = { ...primary, id: "fixture-teen-backup", allAges, ageMin, isAlcoholCentric };
    const { vm, sent, coord } = makeHost({
      a: { firstName: "Ari", age: 16, ...(teenReady ? { teenReady: true, birthKey: 20100115 } : {}) },
      b: { firstName: "Bren", age: 17, ...(teenReady ? { teenReady: true, birthKey: 20090115 } : {}) },
    }, catalog === "local" ? undefined : () => catalog === "present" ? backup : undefined);
    if (catalog !== "present") vm.upsertVenue(backup);
    coord.registerMeetup({
      meetupId: "fixture-teen-closure", app: "friendship", city: "nyc", startMs: at,
      participants: ["a", "b"], primaryVenueId: primary.id, backupVenueId: backup.id,
    });
    const reply = coord.handleInbound("a", "The cafe is closed today.", at);
    expect(reply.handled).toBe(handled);
    expect(coord.getMeetup("fixture-teen-closure")?.activeVenueId).toBe(allowed ? backup.id : primary.id);
    if (allowed) expect(vm.getVenue(backup.id)).toEqual(backup);
    expect(sent.filter(send => send.kind === "backup_pivot").map(send => send.to)).toEqual(allowed ? ["a", "b"] : []);
  });

  test("strips PII and last names while keeping safe outfit and landmark cues", () => {
    const cleaned = sanitizeArrivalCue(
      "I'm at the back patio wearing a red jacket, call me at 415-555-0199 or maya@example.com — Maya Chen",
      ["Chen"],
    );
    expect(cleaned).not.toContain("415-555-0199");
    expect(cleaned).not.toContain("maya@example.com");
    expect(cleaned).not.toContain("Chen");

    const parsed = parseArrivalText("I'm here in a blue jacket near the corner table, text 212-555-0199", ["Smith"]);
    expect(parsed?.state).toBe("arrived");
    expect(parsed?.safeOutfitCue).toBe("blue jacket");
    expect(parsed?.spotLandmark).toContain("corner table");
  });

  test("sends T-75m brief, relays 1-on-1 immediately, pivots on closure, runs no-show guard, and blocks minor relays", () => {
    const startMs = START + 2 * HOUR;
    const sfVenues = ALL_SEED_VENUES.filter(v => v.city === "sf");
    const primary = sfVenues[0]!;
    const backup = sfVenues[1]!;

    const { vm, sent, coord } = makeHost({
      a: { firstName: "Ana", lastName: "Diaz", age: 29 },
      b: { firstName: "Ben", lastName: "Ito", age: 31 },
    });
    coord.registerMeetup({
      meetupId: "m-1",
      app: "ntwrk",
      city: "sf",
      startMs,
      participants: ["a", "b"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
    });

    // T-75m pre-brief
    const briefTick = coord.tick(startMs - 75 * MINUTE);
    expect(briefTick.preBriefs).toEqual(["m-1"]);
    const briefs = sent.filter(s => s.kind === "pre_brief");
    expect(briefs).toHaveLength(2);
    expect(briefs[0]!.body).toContain(primary.name);
    expect(briefs[0]!.body).toContain(backup.name);

    // 1-on-1 immediate arrival relay (strips phone & last name)
    const arr = coord.handleInbound("a", "I'm here wearing a green coat at the front patio! Call 415-555-0199 Ana Diaz", startMs - 5 * MINUTE);
    expect(arr.handled).toBe(true);
    expect(arr.relayedTo).toEqual(["b"]);
    const relayMsg = sent.find(s => s.kind === "arrival_relay" && s.to === "b");
    expect(relayMsg?.body).toContain("green coat");
    expect(relayMsg?.body).not.toContain("415-555-0199");
    expect(relayMsg?.body).not.toContain("Diaz");

    // Canary or RELAY_RULES violation in rawBody is blocked even with arrival cues
    const canaryBlocked = coord.handleInbound("a", "I'm here by the front patio, btw SECRET_CANARY", startMs - 4 * MINUTE);
    expect(canaryBlocked.relayedTo).toEqual([]);
    const scamBlocked = coord.handleInbound("a", "I'm here, please venmo me $50 right now", startMs - 3 * MINUTE);
    expect(scamBlocked.relayedTo).toEqual([]);

    // No-show guard: T+12m ping late member, T+18m notify waiting member
    const t12 = coord.tick(startMs + 13 * MINUTE);
    expect(t12.noShowPings).toEqual(["m-1"]);
    expect(sent.some(s => s.kind === "no_show_ping" && s.to === "b")).toBe(true);

    const t18 = coord.tick(startMs + 19 * MINUTE);
    expect(t18.waitingNotices).toEqual(["m-1"]);
    expect(sent.some(s => s.kind === "waiting_notice" && s.to === "a")).toBe(true);

    // Surprise closure quarantines primary and pivots to backup
    const closeRes = coord.handleInbound("a", "The cafe is closed today!", startMs + 20 * MINUTE);
    expect(closeRes.pivotedToVenueId).toBe(backup.id);
    expect(vm.getVenue(primary.id)?.status).toBe("suspect_closed");
    expect(sent.filter(s => s.kind === "backup_pivot").length).toBe(2);

    // Met closes the window immediately
    const metRes = coord.handleInbound("b", "Found each other, we met up!", startMs + 25 * MINUTE);
    expect(metRes.handled).toBe(true);
    expect(coord.getMeetup("m-1")?.met).toBe(true);
    expect(coord.getMeetup("m-1")?.closed).toBe(true);

    // T+45m window expiration closes an unmet meetup on tick
    coord.registerMeetup({
      meetupId: "m-timeout",
      app: "ntwrk",
      city: "sf",
      startMs,
      participants: ["a", "b"],
      primaryVenueId: primary.id,
    });
    const closedTick = coord.tick(startMs + 46 * MINUTE);
    expect(closedTick.closed).toEqual(["m-timeout"]);

    // Minor meetup: zero briefs and zero arrival relays
    const minorHost = makeHost({
      t1: { firstName: "Sam", age: 16 },
      t2: { firstName: "Alex", age: 17 },
    });
    minorHost.coord.registerMeetup({
      meetupId: "m-teen",
      app: "friendship",
      city: "nyc",
      startMs,
      participants: ["t1", "t2"],
      primaryVenueId: ALL_SEED_VENUES[0]!.id,
    });
    minorHost.coord.tick(startMs - 75 * MINUTE);
    minorHost.coord.handleInbound("t1", "I'm here wearing a red jacket", startMs - 5 * MINUTE);
    expect(minorHost.sent).toHaveLength(0);
  });

  test("groups of 3-6 send a debounced digest instead of immediate per-message spam", () => {
    const startMs = START + 2 * HOUR;
    const { sent, coord } = makeHost({
      a: { firstName: "Ana", age: 29 },
      b: { firstName: "Ben", age: 31 },
      c: { firstName: "Cara", age: 28 },
    });
    coord.registerMeetup({
      meetupId: "g-1",
      app: "friendship",
      city: "nyc",
      startMs,
      participants: ["a", "b", "c"],
      primaryVenueId: ALL_SEED_VENUES[0]!.id,
    });
    const r1 = coord.handleInbound("a", "I'm here at the front patio", startMs - 10 * MINUTE);
    expect(r1.handled).toBe(true);
    expect(r1.relayedTo).toEqual([]);
    expect(sent.filter(s => s.kind === "arrival_relay")).toHaveLength(0);

    coord.handleInbound("b", "On my way, 10 min out", startMs - 9 * MINUTE);
    const flushed = coord.tick(startMs - 7 * MINUTE);
    expect(flushed.digestsFlushed).toEqual(["g-1"]);
    const relays = sent.filter(s => s.kind === "arrival_relay");
    expect(relays.length).toBeGreaterThanOrEqual(2);
    expect(relays.find(s => s.to === "c")?.body).toContain("Ana");
    expect(relays.find(s => s.to === "c")?.body).toContain("Ben");
  });

  test("an ETA text is relayed to the other person as an arrival update", () => {
    const startMs = START + 2 * HOUR;
    const { sent, coord } = makeHost({
      a: { firstName: "Ana", age: 29 },
      b: { firstName: "Ben", age: 31 },
    });
    coord.registerMeetup({
      meetupId: "eta-1",
      app: "ntwrk",
      city: "sf",
      startMs,
      participants: ["a", "b"],
      primaryVenueId: ALL_SEED_VENUES.filter(v => v.city === "sf")[0]!.id,
    });
    const eta = coord.handleInbound("a", "ETA 10 min", startMs - 5 * MINUTE);
    expect(eta.handled).toBe(true);
    expect(eta.relayedTo).toEqual(["b"]);
    expect(sent.find(s => s.kind === "arrival_relay" && s.to === "b")?.body).toBe("Ana is on the way (about 10 min out).");

    const question = coord.handleInbound("b", "what's your ETA?", startMs - 4 * MINUTE);
    expect(question.handled).toBe(false);
    expect(coord.handleInbound("b", "Don't share my ETA 10 min", startMs - 3 * MINUTE).handled).toBe(false);
    expect(sent.filter(s => s.kind === "arrival_relay")).toHaveLength(1);
  });

  test("a hedged late text is relayed to the other person as a late update", () => {
    const startMs = START + 2 * HOUR;
    const { sent, coord } = makeHost({
      a: { firstName: "Ana", age: 29 },
      b: { firstName: "Ben", age: 31 },
    });
    coord.registerMeetup({
      meetupId: "late-1",
      app: "ntwrk",
      city: "sf",
      startMs,
      participants: ["a", "b"],
      primaryVenueId: ALL_SEED_VENUES.filter(v => v.city === "sf")[0]!.id,
    });
    const late = coord.handleInbound("a", "Sorry, running a bit late", startMs - 5 * MINUTE);
    expect(late).toMatchObject({ handled: true, state: "late", relayedTo: ["b"] });
    expect(sent.find(s => s.kind === "arrival_relay" && s.to === "b")?.body).toBe("Ana is running a few min late.");
    expect(coord.handleInbound("b", "Don't tell anyone I'm running a bit late", startMs - 4 * MINUTE).handled).toBe(false);
    expect(sent.filter(s => s.kind === "arrival_relay")).toHaveLength(1);
  });

  test.each([
    { name: "curated venue", verified: true }, { name: "unverified venue mention", verified: false },
  ])("ConsentNetwork only briefs and pivots to verified backups ($name)", async ({ verified }) => {
    const w = new Mini([], { city: "sf", engine: { cities: ["sf"] }, arrivalBriefs: true });
    for (const [id, name, area] of [["s1", "Ana Diaz", "Mission"], ["s2", "Ben Ito", "Hayes Valley"]] as const) {
      w.members.push({
        id,
        name,
        homeCity: "sf",
        state: "normal",
        joinedAt: w.clock.now(),
        age: 30,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["social", "hobby"],
          quietHours: [23, 7],
          romanceOptIn: false,
          formats: ["one_to_one"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "sf", type: "home", areas: [area] });
    }
    await w.onboard("s1", "s2");

    const oppId = w.propose(["s1", "s2"], { category: "social", objective: "Coffee hangout" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    await w.answerProbes(["s1", "s2"]);
    const opp = w.net.opps.get(oppId)!;
    expect(opp.stage).toBe("scheduled");
    expect(opp.meetingAt).toBeDefined();
    expect(opp.backupVenueId).toBeDefined();
    const backup = ALL_SEED_VENUES.find(v => v.id === opp.backupVenueId);
    if (!backup) throw new Error("The booking did not choose a curated backup");
    const unverified = { ...backup, name: "Community Coffee", id: "org-sf-community-coffee", source: "listing" } satisfies VenueRecord;
    if (!verified) {
      const saved = structuredClone(w.net.exportState());
      const booking = saved.opps.find(item => item.id === oppId);
      const meetup = saved.meetups?.meetups.find(item => item.meetupId === oppId);
      if (!booking || !meetup || !saved.venues) throw new Error("The booking was not persisted");
      booking.backupVenueId = unverified.id;
      meetup.backupVenueId = unverified.id;
      saved.venues.venues.push(unverified);
      w.net.importState(saved);
    }

    // Advance into T-75m PreBrief window -> pre_brief delivered with venue street address and 0 guard_blocked
    const preBriefAt = opp.meetingAt! - 70 * MINUTE;
    w.clock.set(preBriefAt);
    await w.net.tick(w.clock.now());
    const briefs = w.sent.filter(s => s.meta.proposalId === oppId && s.meta.type === "reminder" && /Heads up for/i.test(s.body));
    expect(briefs).toHaveLength(2);
    expect.soft(briefs.every(brief => brief.body.includes((verified ? backup : unverified).name))).toBe(verified);
    expect(w.log("guard_blocked")).toHaveLength(0);

    // Surprise closure in ActiveArrival -> backup_pivot delivered to both with backup venue street address and 0 guard_blocked
    w.clock.set(opp.meetingAt! - 15 * MINUTE);
    await w.say("s2", "On my way!");
    w.clock.set(opp.meetingAt! - 10 * MINUTE);
    expect.soft(w.net.checkBackupPivot(oppId, { closed: true }, { apply: false }).shouldPivot).toBe(verified);
    await w.say("s1", "The cafe is closed today!");
    const pivots = w.sent.filter(s => s.meta.proposalId === oppId && s.meta.type === "venue_pivot" && /Quick pivot:/i.test(s.body));
    expect.soft(pivots).toHaveLength(verified ? 2 : 0);
    expect.soft(w.net.opps.get(oppId)?.venueId).toBe(verified ? backup.id : opp.venueId);
    expect(pivots.every(s => networkTextCanProduceInboxItem(false, s.meta.type ?? ""))).toBe(true);
    expect(w.log("guard_blocked")).toHaveLength(0);
  });

  test("a venue disruption pivot from the booking backup projects to the inbox with a reply-safe summary address", async () => {
    const w = new Mini([], { city: "sf", engine: { cities: ["sf"] }, arrivalBriefs: true });
    for (const [id, name, area] of [["s1", "Ana Diaz", "Mission"], ["s2", "Ben Ito", "Hayes Valley"]] as const) {
      w.members.push({
        id,
        name,
        homeCity: "sf",
        state: "normal",
        joinedAt: w.clock.now(),
        age: 30,
        unansweredProactive: 0,
        prefs: {
          categoriesOptIn: ["social", "hobby"],
          quietHours: [23, 7],
          romanceOptIn: false,
          formats: ["one_to_one"],
          maxTravelMinutes: 45,
          onlyWhenAsked: false,
        },
      });
      w.presence.push({ memberId: id, city: "sf", type: "home", areas: [area] });
    }
    await w.onboard("s1", "s2");
    const oppId = w.propose(["s1", "s2"], { category: "social", objective: "Coffee hangout" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    await w.answerProbes(["s1", "s2"]);
    const opp = w.net.opps.get(oppId)!;
    expect(opp.stage).toBe("scheduled");
    expect(opp.backupVenueId).toBeDefined();
    const backup = w.net.venues.getVenue(opp.backupVenueId!)!;
    expect(backup.address).toBeDefined();
    w.net.meetups.getMeetup(oppId)!.backupVenueId = undefined;
    w.clock.set(opp.meetingAt! - 15 * MINUTE);
    await w.say("s2", "On my way!");
    w.clock.set(opp.meetingAt! - 10 * MINUTE);
    await w.say("s1", "The cafe is closed today!");
    const pivots = w.sent.filter(s => s.meta.proposalId === oppId && s.meta.type === "venue_pivot" && s.body.includes(backup.address!));
    expect(pivots.map(s => s.to).sort()).toEqual(["s1", "s2"]);
    expect(pivots.every(s => networkTextCanProduceInboxItem(false, s.meta.type ?? ""))).toBe(true);
    expect(pivots[0]!.body).toContain(backup.address!);
    expect(w.net.publicMeetupVenueAddress(oppId, pivots[0]!.body)).toBe(backup.address);
    expect(w.log("guard_blocked")).toHaveLength(0);
  });
});

describe("career work-intro regression (no physical venues or meetings)", () => {
  test("Cofounder and career professional intros never pick a venue, pick WarmEmail/RelayShare/Video channels when transports exist, and run T+72h bounce + T+7d 10:00 local outcome check-ins", async () => {
    const emails: Record<string, string> = { a: "ana@example.com", b: "ben@example.com" };
    const sentEmails: Array<{ oppId: string; candidateEmail: string; managerEmail: string }> = [];
    const w = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 30, area: "Williamsburg", interests: ["startups", "ai"], skills: ["typescript"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 33, area: "SoHo", interests: ["startups", "ai"], skills: ["product"], quietHours: [23, 7] },
      ],
      {
        app: "career",
        workIntroEmailOf: id => emails[id],
      },
      {
        sendWorkEmail: req => {
          sentEmails.push({ oppId: req.oppId, candidateEmail: req.candidateEmail, managerEmail: req.managerEmail });
          return { delivered: true, sentAt: req.at };
        },
      },
    );
    await w.onboard("a", "b");
    w.intents.push(
      { id: "cf-a", memberId: "a", app: "career", objective: cofounderIntentObjective, category: "professional", details: cofounderConsentMarker, horizonDays: 60, status: "active", createdAt: w.clock.now() },
      { id: "cf-b", memberId: "b", app: "career", objective: cofounderIntentObjective, category: "professional", details: cofounderConsentMarker, horizonDays: 60, status: "active", createdAt: w.clock.now() },
    );

    const oppId = w.propose(["a", "b"], { category: "professional", objective: "Cofounder intro" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    const opp = w.net.opps.get(oppId)!;
    opp.lane = "Cofounder";
    opp.cofounderIntents = { a: "cf-a", b: "cf-b" };
    await w.answerProbes(["a", "b"]);

    expect(opp.stage).toBe("scheduled");
    expect(sentEmails).toHaveLength(1);
    // Core regression assertions: NEVER a physical venue or "venue" log event!
    expect(opp.venue).toBeUndefined();
    expect(opp.venueId).toBeUndefined();
    expect(opp.venueArea).toBeUndefined();
    expect(w.log("venue")).toHaveLength(0);
    expect(opp.workIntro?.channel).toBe("WarmEmail");
    expect(opp.workIntro?.emailSentAt).toBeDefined();
    // F57: followupDueAt is always 10:00 local business hours
    const dueParts = localParts(opp.workIntro!.followupDueAt!, CITY_TZ.nyc);
    expect(dueParts.hour).toBe(10);
    expect(dueParts.minute).toBe(0);
    expect(w.log("work_intro")).toHaveLength(1);

    const reveals = w.sent.filter(s => s.meta.type === "proposal" && s.meta.proposalId === oppId);
    expect(reveals).toHaveLength(2);
    for (const r of reveals) {
      expect(r.body).toMatch(/email intro/i);
      expect(r.body).not.toMatch(/\b(bar|cafe|coffee shop|park|you're both set)\b/i);
    }

    // T+72h bounce check fires on unanswered WarmEmail
    await w.run(73 * HOUR);
    expect(opp.workBounceSent).toBe(true);
    expect(w.log("work_intro_bounce_check")).toHaveLength(1);
    const bounces = w.sent.filter(s => s.meta.proposalId === oppId && /come through|connect|intro/i.test(s.body) && s.meta.type === "info");
    expect(bounces.length).toBeGreaterThanOrEqual(2);
    await w.say("a", "Yes, got the email!");
    await w.say("b", "Yes, connected over email!");

    // T+7d outcome check-in
    await w.run(5 * DAY);
    expect(opp.stage).toBe("done");
    expect(w.log("work_intro_outcome_checkin")).toHaveLength(1);
    const checkins = w.sent.filter(s => s.meta.proposalId === oppId && s.meta.type === "feedback_request");
    expect(checkins).toHaveLength(2);
  });

  test("career work intro never fabricates WarmEmail or linkless ScheduledVideo without real transports, and skips spurious bounce checks on RelayShare or answered threads", async () => {
    const emails: Record<string, string> = { a: "ana@example.com", b: "ben@example.com" };
    // Even with emails on file, missing sendWorkEmail transport falls back honestly to RelayShare
    const wNoEmailTransport = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 30, area: "Williamsburg", interests: ["startups"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 33, area: "SoHo", interests: ["startups"], quietHours: [23, 7] },
      ],
      { app: "career", workIntroEmailOf: id => emails[id] },
    );
    await wNoEmailTransport.onboard("a", "b");

    const oppId = wNoEmailTransport.propose(["a", "b"], { category: "professional", objective: "Engineering role intro" });
    await wNoEmailTransport.runUntil(() => wNoEmailTransport.net.opps.has(oppId), 2 * DAY);
    const opp = wNoEmailTransport.net.opps.get(oppId)!;
    await wNoEmailTransport.answerProbes(["a", "b"]);

    expect(opp.stage).toBe("scheduled");
    expect(opp.venue).toBeUndefined();
    expect(opp.venueId).toBeUndefined();
    expect(wNoEmailTransport.log("venue")).toHaveLength(0);
    expect(opp.workIntro?.channel).toBe("RelayShare");
    expect(opp.workIntro?.emailSentAt).toBeUndefined();
    const relayReveals = wNoEmailTransport.sent.filter(s => s.meta.type === "proposal" && s.meta.proposalId === oppId);
    expect(relayReveals).toHaveLength(2);
    for (const r of relayReveals) {
      expect(r.body).not.toMatch(/warm email intro/i);
    }
    // RelayShare does NOT emit spurious T+72h email bounce checks
    await wNoEmailTransport.run(73 * HOUR);
    expect(opp.workBounceSent).toBeFalsy();
    expect(wNoEmailTransport.log("work_intro_bounce_check")).toHaveLength(0);

    // Without createVideoMeeting, mutual video slot falls back honestly to RelayShare (never linkless video claim)
    const wNoVideoProvider = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 30, area: "Williamsburg", interests: ["startups", "video"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 33, area: "SoHo", interests: ["startups", "video"], quietHours: [23, 7] },
      ],
      { app: "career" },
    );
    await wNoVideoProvider.onboard("a", "b");
    const noLinkOppId = wNoVideoProvider.propose(["a", "b"], { category: "professional", objective: "Video intro without provider" });
    await wNoVideoProvider.runUntil(() => wNoVideoProvider.net.opps.has(noLinkOppId), 2 * DAY);
    const noLinkOpp = wNoVideoProvider.net.opps.get(noLinkOppId)!;
    await wNoVideoProvider.answerProbes(["a", "b"], () => "a works");
    expect(noLinkOpp.workIntro?.channel).toBe("RelayShare");
    const noLinkReveals = wNoVideoProvider.sent.filter(s => s.meta.type === "proposal" && s.meta.proposalId === noLinkOppId);
    for (const r of noLinkReveals) expect(r.body).not.toMatch(/set for a .*video intro/i);

    // With createVideoMeeting configured, ScheduledVideo persists real videoUrl and includes join link
    const wVid = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 30, area: "Williamsburg", interests: ["startups", "video"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 33, area: "SoHo", interests: ["startups", "video"], quietHours: [23, 7] },
      ],
      { app: "career" },
      {
        createVideoMeeting: req => ({ url: `https://meet.ntwrk.party/room/${req.oppId}` }),
      },
    );
    await wVid.onboard("a", "b");
    const vidOppId = wVid.propose(["a", "b"], { category: "professional", objective: "Video intro" });
    await wVid.runUntil(() => wVid.net.opps.has(vidOppId), 2 * DAY);
    const vidOpp = wVid.net.opps.get(vidOppId)!;
    await wVid.answerProbes(["a", "b"], () => "a works");
    expect(vidOpp.stage).toBe("scheduled");
    expect(vidOpp.venue).toBeUndefined();
    expect(vidOpp.venueId).toBeUndefined();
    expect(wVid.log("venue")).toHaveLength(0);
    expect(vidOpp.workIntro?.channel).toBe("ScheduledVideo");
    expect(vidOpp.workIntro?.videoSlotAt).toBeDefined();
    expect(vidOpp.workIntro?.videoUrl).toBe(`https://meet.ntwrk.party/room/${vidOppId}`);
    const vidReveals = wVid.sent.filter(s => s.meta.type === "proposal" && s.meta.proposalId === vidOppId);
    expect(vidReveals).toHaveLength(2);
    for (const r of vidReveals) expect(r.body).toContain(`https://meet.ntwrk.party/room/${vidOppId}`);

    // Answered WarmEmail thread skips T+72h bounce check AND outcome check-in defers during quiet hours
    const wAnswered = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 30, area: "Williamsburg", interests: ["startups"], quietHours: [21, 9] },
        { id: "b", name: "Ben Ito", age: 33, area: "SoHo", interests: ["startups"], quietHours: [21, 9] },
      ],
      { app: "career", workIntroEmailOf: id => emails[id] },
      { sendWorkEmail: req => ({ delivered: true, sentAt: req.at }) },
    );
    await wAnswered.onboard("a", "b");
    const ansOppId = wAnswered.propose(["a", "b"], { category: "professional", objective: "Answered email intro" });
    await wAnswered.runUntil(() => wAnswered.net.opps.has(ansOppId), 2 * DAY);
    const ansOpp = wAnswered.net.opps.get(ansOppId)!;
    await wAnswered.answerProbes(["a", "b"]);
    expect(ansOpp.workIntro?.channel).toBe("WarmEmail");
    ansOpp.workIntro!.respondedAt = wAnswered.clock.now() + HOUR;
    await wAnswered.run(73 * HOUR);
    expect(ansOpp.workBounceSent).toBeFalsy();
    expect(wAnswered.log("work_intro_bounce_check")).toHaveLength(0);

    // Quiet-hours check in evaluateFollowupSend: force followupDueAt to 22:00 local while both have [21, 9] quiet hours
    const quietDue = fromLocal(2026, 10, 15, 22, CITY_TZ.nyc);
    ansOpp.workIntro!.followupDueAt = quietDue;
    wAnswered.clock.set(quietDue + MINUTE);
    await wAnswered.net.tick(wAnswered.clock.now());
    expect(ansOpp.feedbackSent).toBeFalsy();
    wAnswered.clock.set(fromLocal(2026, 10, 16, 10, CITY_TZ.nyc));
    await wAnswered.net.tick(wAnswered.clock.now());
    expect(ansOpp.feedbackSent).toBe(true);
  });

  test("isValidWorkVideoLink and fetchMediaCapped reject SSRF, credentials, non-HTTPS, and whitespace", async () => {
    expect(isValidWorkVideoLink("https://meet.ntwrk.party/room/123")).toBe(true);
    expect(isValidWorkVideoLink("http://meet.ntwrk.party/room/123")).toBe(false);
    expect(isValidWorkVideoLink("https://user:pass@meet.ntwrk.party/room/123")).toBe(false);
    expect(isValidWorkVideoLink("https://meet.ntwrk.party/room/123 extra")).toBe(false);
    expect(isValidWorkVideoLink("https://meet.ntwrk.party/room/123\ninjected")).toBe(false);
    expect(isValidWorkVideoLink("https://127.0.0.1:8080/room/123")).toBe(false);

    let called = 0;
    const spyFetch: typeof fetch = async () => {
      called += 1;
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    };
    for (const url of [
      "https://169.254.169.254/latest/meta-data/",
      "https://evil.example/photo.jpg",
      "https://user:pass@media.blooio.com/photo.jpg",
      "https://media.blooio.com:8443/photo.jpg",
      "http://127.0.0.1:45555/photo.jpg",
    ]) {
      expect(await fetchMediaCapped(url, 1024, { PLATFORM_ENV: "production" }, spyFetch)).toBeUndefined();
    }
    expect(called).toBe(0);

    const allowed = await fetchMediaCapped("https://media.blooio.com/photo.jpg", 1024, { PLATFORM_ENV: "production" }, spyFetch);
    expect(allowed).toEqual(new Uint8Array([1, 2, 3]));
    expect(called).toBe(1);
  });

  test("Gig lane work intros route through chooseGigIntroChannel defaulting to RelayShare and honoring warm_email", async () => {
    const emails: Record<string, string> = { a: "worker@example.com", b: "poster@example.com" };
    const sentEmails: string[] = [];
    const wGig = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 29, area: "Williamsburg", interests: ["design"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 34, area: "SoHo", interests: ["design"], quietHours: [23, 7] },
      ],
      { app: "career", workIntroEmailOf: id => emails[id] },
      {
        sendWorkEmail: req => {
          sentEmails.push(req.oppId);
          return { delivered: true, sentAt: req.at };
        },
      },
    );
    await wGig.onboard("a", "b");

    const defaultGigOppId = wGig.propose(["a", "b"], {
      category: "professional",
      objective: "Short-term design sprint",
    });
    await wGig.runUntil(() => wGig.net.opps.has(defaultGigOppId), 2 * DAY);
    const defaultGigOpp = wGig.net.opps.get(defaultGigOppId)!;
    defaultGigOpp.lane = "Gig";
    await wGig.answerProbes(["a", "b"]);
    expect(defaultGigOpp.stage).toBe("scheduled");
    expect(defaultGigOpp.venue).toBeUndefined();
    expect(defaultGigOpp.workIntro?.channel).toBe("RelayShare");
    expect(sentEmails).toEqual([]);

    const wGigEmail = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 29, area: "Williamsburg", interests: ["design"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 34, area: "SoHo", interests: ["design"], quietHours: [23, 7] },
      ],
      { app: "career", workIntroEmailOf: id => emails[id] },
      {
        sendWorkEmail: req => {
          sentEmails.push(req.oppId);
          return { delivered: true, sentAt: req.at };
        },
      },
    );
    await wGigEmail.onboard("a", "b");
    const emailGigOppId = wGigEmail.propose(["a", "b"], {
      category: "professional",
      objective: "Short-term design sprint over email",
    });
    await wGigEmail.runUntil(() => wGigEmail.net.opps.has(emailGigOppId), 2 * DAY);
    const emailGigOpp = wGigEmail.net.opps.get(emailGigOppId)!;
    emailGigOpp.lane = "Gig";
    emailGigOpp.tags.push("warm_email");
    await wGigEmail.answerProbes(["a", "b"]);
    expect(emailGigOpp.stage).toBe("scheduled");
    expect(emailGigOpp.workIntro?.channel).toBe("WarmEmail");
    expect(sentEmails).toEqual([emailGigOppId]);
  });
});


test("an organic mention that only differs in punctuation keeps the existing venue record", () => {
  const vm = new VenueManager({ seedVenues: [] });
  const added = vm.recordOrganicMention("sf", "Blue Bottle Coffee", "Hayes Valley");
  vm.quarantineVenue(added.id, "m1", START);
  expect(vm.getVenue(added.id)?.status).toBe("suspect_closed");
  const again = vm.recordOrganicMention("sf", "Blue-Bottle Coffee", "Mission");
  expect(again.id).toBe(added.id);
  expect(again.name).toBe("Blue Bottle Coffee");
  expect(vm.getVenue(added.id)?.status).toBe("suspect_closed");
});
