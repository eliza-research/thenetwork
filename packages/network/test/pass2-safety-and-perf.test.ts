// spec/meetupCoordination.md, "Story: Coordinate safe on-site arrivals and backup pivots"
import { describe, expect, test } from "vitest";
import {
  ALL_SEED_VENUES,
  CITY_TZ,
  DAY,
  fromLocal,
  getCity,
  HOUR,
  isVenueOpenAt,
  LAUNCH_CITIES,
  LLMBudget,
  MINUTE,
  seedVenuesForCity,
  SimClock,
  type VenueRecord,
} from "@thenetwork/core";
import {
  MeetupCoordinator,
  VenueManager,
  meetingSpot,
  parseArrivalText,
  seedVenueToGeoVenue,
  whenPhrase,
  type MeetupCoordHost,
  type VenueManagerState,
} from "../src/index.ts";
import { understandPrompt } from "../src/extract.ts";
import { createRelayClefCache, relayClassifierFromEnv } from "../service/relay-endpoint.ts";
import { hireSeatCurrent, readHireEvidence } from "../src/career-hire-dispatch.ts";
import { seatIdOf } from "../src/jobs.ts";
import { isDevLoopbackAllowed, resolvePublicHttpsUrl } from "../../core/src/dev-loopback.ts";
import { llmUsageForDay } from "../service/review-judge.ts";
import { dayOf } from "../service/cost.ts";
import { Mini, START } from "./mini.ts";

describe("Pass 2 safety, routing, and performance regressions", () => {
  test("teen brewery exclusion across all 5 cities in seedVenueToGeoVenue and meetingSpot", () => {
    const namedBreweries = ["sf-biergarten-hayes", "sf-cellarmaker-mission", "nyc-threes-brewing"];
    for (const id of namedBreweries) {
      const rec = ALL_SEED_VENUES.find(v => v.id === id);
      expect(rec, `expected seed venue ${id}`).toBeDefined();
      expect(rec!.isAlcoholCentric).toBe(true);
      expect(rec!.allAges).toBe(false);
      expect(seedVenueToGeoVenue(rec!).allAges).toBe(false);
    }

    for (const city of LAUNCH_CITIES) {
      const cityVenues = ALL_SEED_VENUES.filter(v => v.city === city);
      for (const v of cityVenues) {
        if (v.isAlcoholCentric || v.isBarOnly || v.allAges !== true) {
          expect(seedVenueToGeoVenue(v).allAges).toBe(false);
        }
      }

      // Force meetingSpot to evaluate every city's seed venues for a minor roster.
      const spot = meetingSpot([], "social", ["food", "outdoors", "social"], true, city, {
        venues: cityVenues,
      });
      expect(spot).toBeDefined();
      const picked = cityVenues.find(v => v.id === spot!.venue.id);
    expect(picked).toBeDefined();
      expect(picked!.allAges).toBe(true);
      expect(picked!.isAlcoholCentric).toBe(false);
      expect(picked!.isBarOnly).toBe(false);
      expect(namedBreweries).not.toContain(picked!.id);
    }
  });

  test("heavy_drinker is not treated as nonDrinker, spend/budget tags apply, and venuePassesRedLines uses city timezone + live catalog", async () => {
    const la = new Mini([], { city: "la", engine: { cities: ["la"] } });
    for (const [id, name, area] of [
      ["d1", "Devon", "Silver Lake"],
      ["d2", "Sam", "Echo Park"],
      ["s1", "Nadia", "Silver Lake"],
      ["day1", "Clara", "Silver Lake"],
    ] as const) {
      la.members.push({
        id,
        name,
        homeCity: "la",
        state: "normal",
        joinedAt: la.clock.now(),
        age: 29,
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
      la.presence.push({ memberId: id, city: "la", type: "home", areas: [area] });
    }
    la.facets.push(
      {
        id: "f-heavy",
        memberId: "d1",
        kind: "trait",
        value: "heavy_drinker",
        tags: ["heavy_drinker"],
        scope: "matchable",
        provenance: "said",
        confidence: 1,
      },
      {
        id: "f-sober",
        memberId: "s1",
        kind: "boundary",
        value: "strict_sober",
        tags: ["strict_sober"],
        scope: "agent_private",
        provenance: "said",
        confidence: 1,
      },
      {
        id: "f-daytime",
        memberId: "day1",
        kind: "boundary",
        value: "daytime_only",
        tags: ["daytime_only"],
        scope: "agent_private",
        provenance: "said",
        confidence: 1,
      },
      {
        id: "f-spend",
        memberId: "d2",
        kind: "preference",
        value: "low spend",
        tags: ["hv:spend:lowtier"],
        scope: "matchable",
        provenance: "said",
        confidence: 1,
      },
    );
    await la.onboard("d1", "d2", "s1", "day1");

    const barOrBrewery = ALL_SEED_VENUES.find(v => v.city === "la" && v.isAlcoholCentric)!;
    const cafe = ALL_SEED_VENUES.find(v => v.city === "la" && !v.isAlcoholCentric && v.allAges && v.priceTier <= 2)!;
    // 2026-10-08 23:00 UTC = 16:00 PDT (LA daytime) vs 19:00 EDT (NYC after-dark!)
    const fourPmLaMs = Date.UTC(2026, 9, 8, 23, 0);

    // heavy_drinker must NOT be rejected from alcohol-centric venue as a non-drinker
    expect(la.net.venuePassesRedLines(barOrBrewery, ["d1"], fourPmLaMs)).toBe(true);
    // d2 has hv:spend:lowtier (tier 1 cap), so tier-2 barOrBrewery is rejected for ["d1", "d2"]
    expect(la.net.venuePassesRedLines(barOrBrewery, ["d1", "d2"], fourPmLaMs)).toBe(false);
    // strict_sober IS rejected from alcohol-centric venue
    expect(la.net.venuePassesRedLines(barOrBrewery, ["s1"], fourPmLaMs)).toBe(false);
    // Default tz is this.cityTz() (America/Los_Angeles): 4 PM LA is daytime, NOT after-dark!
    expect(la.net.venuePassesRedLines(cafe, ["day1", "d2"], fourPmLaMs)).toBe(true);
    expect(la.net.venuePassesRedLines(cafe, ["day1", "d2"], fourPmLaMs, CITY_TZ.nyc)).toBe(false);

    // hv:spend:lowtier caps budget tier to 1 and live VenueManager quarantines are respected by pickVenueWithRedLines
    const firstPick = la.net.pickVenueWithRedLines(["d1", "d2"], fourPmLaMs, { city: "la", mode: "love" });
    expect(firstPick.primary).toBeDefined();
    expect(firstPick.primary!.venue.priceTier).toBeLessThanOrEqual(1);
    const chosenId = firstPick.primary!.venue.id;
    la.net.venues.quarantineVenue(chosenId, "d1", fourPmLaMs);
    const secondPick = la.net.pickVenueWithRedLines(["d1", "d2"], fourPmLaMs, { city: "la", mode: "love" });
    expect(secondPick.primary?.venue.id).not.toBe(chosenId);
  });

  test("MeetupCoordinator handles venue_full pivot without quarantine, halts relay on panic, and blocks minors", () => {
    const startMs = START + 2 * HOUR;
    const sfVenues = ALL_SEED_VENUES.filter(v => v.city === "sf");
    const primary = sfVenues[0]!;
    const backup = sfVenues[1]!;

    const vm = new VenueManager();
    const sent: { to: string; body: string; kind: string }[] = [];
    let panicked = false;
    const parties: Record<string, { firstName: string; age: number }> = {
      a: { firstName: "Ana", age: 29 },
      b: { firstName: "Ben", age: 31 },
    };
    const host: MeetupCoordHost = {
      venues: vm,
      ratesPhotos: false,
      party: (_id, memberId) => {
        const p = parties[memberId];
        return p ? { id: memberId, firstName: p.firstName, age: p.age, optedOut: false, confirmed: true } : undefined;
      },
      blocked: () => false,
      panicTriggered: () => panicked,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { sent.push({ to, body, kind: meta.kind }); },
    };
    const coord = new MeetupCoordinator(host);
    coord.registerMeetup({
      meetupId: "m-full",
      app: "ntwrk",
      city: "sf",
      startMs,
      participants: ["a", "b"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
    });

    expect(parseArrivalText("This place is completely packed, no tables left")?.state).toBe("venue_full");

    // spec/meetupArrival.md: an arrival update reports what the member said; a negated cue is not an arrival, a meeting, or a closure.
    expect(parseArrivalText("haven't found them yet")?.state).toBe("cannot_find");
    expect(parseArrivalText("we haven't met up yet")?.state).toBe("cannot_find");
    expect(parseArrivalText("still haven't found them")?.state).toBe("cannot_find");
    expect(parseArrivalText("haven't yet found them")?.state).toBe("cannot_find");
    expect(parseArrivalText("haven't actually found them")?.state).toBe("cannot_find");
    expect(parseArrivalText("we haven't met before but I'm here")?.state).toBe("arrived");
    expect(parseArrivalText("haven't seen this place before, I'm outside")?.state).toBe("arrived");
    expect(parseArrivalText("I'm not late, I'm here")?.state).toBe("arrived");
    expect(parseArrivalText("can't wait, found them!")?.state).toBe("met");
    expect(parseArrivalText("haven't made it yet")).toBeUndefined();
    expect(parseArrivalText("it's not closed today")).toBeUndefined();
    expect(parseArrivalText("not at capacity")).toBeUndefined();
    expect(parseArrivalText("nope, not seated yet")).toBeUndefined();
    expect(parseArrivalText("I won't be late")).toBeUndefined();
    expect(parseArrivalText("not on my way yet")).toBeUndefined();
    expect(parseArrivalText("found them")?.state).toBe("met");
    expect(parseArrivalText("it's not open")?.state).toBe("venue_closed");

    // venue_full pivots to backup WITHOUT quarantining the primary venue
    const fullRes = coord.handleInbound("a", "The cafe is completely full, no tables left!", startMs - 10 * MINUTE);
    expect(fullRes.handled).toBe(true);
    expect(fullRes.state).toBe("venue_full");
    expect(fullRes.pivotedToVenueId).toBe(backup.id);
    expect(vm.getVenue(primary.id)?.status).toBe("active");
    expect(vm.getVenue(primary.id)?.closureReports).toBe(0);
    expect(sent.filter(s => s.kind === "backup_pivot")).toHaveLength(2);
    expect(sent[0]!.body).toContain("is full");

    // Panic halts arrival relays immediately
    panicked = true;
    const panicRes = coord.handleInbound("a", "I'm here by the front entrance wearing a blue coat", startMs - 5 * MINUTE);
    expect(panicRes.relayedTo).toEqual([]);
    expect(panicRes.blockedReason).toBe("panic_triggered");
    expect(sent.filter(s => s.kind === "arrival_relay")).toHaveLength(0);

    // Minor in meetup blocks all arrival relays
    const minorCoord = new MeetupCoordinator({
      ...host,
      panicTriggered: () => false,
      party: (_id, memberId) => {
        if (memberId === "t1") return { id: "t1", firstName: "Sam", age: 16, optedOut: false, confirmed: true };
        if (memberId === "t2") return { id: "t2", firstName: "Alex", age: 17, optedOut: false, confirmed: true };
        return undefined;
      },
    });
    minorCoord.registerMeetup({
      meetupId: "m-minor",
      app: "friendship",
      city: "sf",
      startMs,
      participants: ["t1", "t2"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
    });
    const minorRes = minorCoord.handleInbound("t1", "I'm here wearing a green jacket", startMs - 5 * MINUTE);
    expect(minorRes.relayedTo).toEqual([]);
    expect(minorRes.blockedReason).toBe("minor_policy");
  });

  test("parseArrivalText reads first-person arrivals without 'just' or a singular subject", () => {
    expect(parseArrivalText("I got here")?.state).toBe("arrived");
    expect(parseArrivalText("we’re here")?.state).toBe("arrived");
    expect(parseArrivalText("I walked in")?.state).toBe("arrived");
    expect(parseArrivalText("we arrived")?.state).toBe("arrived");
    expect(parseArrivalText("we got here")?.state).toBe("arrived");
    expect(parseArrivalText("we’re outside")?.state).toBe("arrived");
    expect(parseArrivalText("we are here")?.state).toBe("arrived");
    expect(parseArrivalText("I am outside")?.state).toBe("arrived");
    expect(parseArrivalText("I am out front")?.state).toBe("arrived");
    expect(parseArrivalText("we are outside")?.state).toBe("arrived");
    expect(parseArrivalText("we are out front")?.state).toBe("arrived");
    expect(parseArrivalText("I am not outside")).toBeUndefined();
    expect(parseArrivalText("we are not outside")).toBeUndefined();
    expect(parseArrivalText("just got here")?.state).toBe("arrived");
    expect(parseArrivalText("I’m here")?.state).toBe("arrived");
    expect(parseArrivalText("has anyone arrived yet?")).toBeUndefined();
    expect(parseArrivalText("he arrived")).toBeUndefined();
    expect(parseArrivalText("they got here")).toBeUndefined();
    expect(parseArrivalText("got here")).toBeUndefined();
    expect(parseArrivalText("arrived")).toBeUndefined();
  });
  test("parseArrivalText keeps ETAs of 100+ minutes, clamped to 90", () => {
    expect(parseArrivalText("I’ll be 120 minutes late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("I’m running 120 minutes late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("on my way, 120 min out")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("be there in 100 minutes")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("I’ll be 99 minutes late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("I’ll be 10 minutes late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("I'm running an hour late")).toEqual({ state: "late", etaMinutes: 60 });
    expect(parseArrivalText("half an hour late")).toEqual({ state: "late", etaMinutes: 30 });
    expect(parseArrivalText("I'll be 2 hours late")).toEqual({ state: "late", etaMinutes: 90 });
    expect(parseArrivalText("be there in an hour")).toEqual({ state: "en_route", etaMinutes: 60 });
    expect(parseArrivalText("on my way, an hour out")).toEqual({ state: "en_route", etaMinutes: 60 });
    expect(parseArrivalText("On my way, I worked for an hour.")).toEqual({ state: "en_route" });
  });

  test("parseArrivalText binds the duration to the recognized arrival cue", () => {
    expect(parseArrivalText("I worked for 120 minutes. On my way, 10 minutes away.")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("On my way, I worked for 120 minutes.")).toEqual({ state: "en_route" });
    expect(parseArrivalText("I worked for 25 minutes. On my way, 10 minutes away.")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("On my way. About 999 minutes.")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("I'm running 10-120 minutes late.")).toEqual({ state: "late", etaMinutes: 10 });
  });

  test("parseArrivalText reads spelled-out arrival ETAs", () => {
    expect(parseArrivalText("I'll be there in ten minutes")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("be there in ten minutes")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("I'll be there in twenty-five minutes")).toEqual({ state: "en_route", etaMinutes: 25 });
    expect(parseArrivalText("I'll be there in twenty five minutes")).toEqual({ state: "en_route", etaMinutes: 25 });
    expect(parseArrivalText("I'll be there in five minutes")).toEqual({ state: "en_route", etaMinutes: 5 });
    expect(parseArrivalText("I'm on my way, ten minutes out")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("I worked for ten minutes. On my way, 10 minutes away.")).toEqual({ state: "en_route", etaMinutes: 10 });
    expect(parseArrivalText("I'll be ten minutes late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("I'm running ten minutes late")).toEqual({ state: "late", etaMinutes: 10 });
    expect(parseArrivalText("I'll be there in twenty-one minutes")).toEqual({ state: "en_route", etaMinutes: 21 });
    expect(parseArrivalText("I'll be there in twenty two minutes")).toEqual({ state: "en_route", etaMinutes: 22 });
    expect(parseArrivalText("I'll be there in thirty-six minutes")).toEqual({ state: "en_route", etaMinutes: 36 });
    expect(parseArrivalText("I'll be there in thirteen minutes")).toEqual({ state: "en_route", etaMinutes: 13 });
    expect(parseArrivalText("I'll be there in sixty minutes")).toEqual({ state: "en_route", etaMinutes: 60 });
    expect(parseArrivalText("I'll be there in ninety-five minutes")).toEqual({ state: "en_route", etaMinutes: 90 });
    expect(parseArrivalText("I'll be there in one hundred and five minutes")).toBeUndefined();
    expect(parseArrivalText("I'll be there in ten meetings")).toBeUndefined();
    expect(parseArrivalText("One meeting is late")).toBeUndefined();
    expect(parseArrivalText("I worked for ten minutes.")).toBeUndefined();
  });

  test("VenueManager.exportState is delta-only (< 1 KB fresh) and preserves round-trip parity for delta and legacy full snapshots", () => {
    const fresh = new VenueManager();
    const freshJson = JSON.stringify(fresh.exportState());
    expect(freshJson.length).toBeLessThan(1024);
    expect(fresh.exportState().venues).toHaveLength(0);

    // Mutate one venue, add one organic venue, record visit & rejection
    const target = ALL_SEED_VENUES.find(v => v.city === "sf")!;
    fresh.quarantineVenue(target.id, "m1", START);
    const organic = fresh.recordOrganicMention("sf", "Sightglass Roasters", "SoMa / Yerba Buena");
    fresh.recordVisit("m1", ALL_SEED_VENUES[0]!.id);
    fresh.recordRejection("m2", ALL_SEED_VENUES[1]!.id);

    const deltaState = fresh.exportState();
    expect(deltaState.venues).toHaveLength(2);
    expect(JSON.stringify(deltaState).length).toBeLessThan(4096);

    const fromDelta = new VenueManager();
    fromDelta.importState(deltaState);
    expect(fromDelta.count()).toBe(ALL_SEED_VENUES.length + 1);
    expect(fromDelta.getVenue(target.id)?.status).toBe("suspect_closed");
    expect(fromDelta.getVenue(organic.id)?.name).toBe("Sightglass Roasters");
    expect(fromDelta.visitedBy("m1")).toContain(ALL_SEED_VENUES[0]!.id);
    expect(fromDelta.rejectedBy("m2")).toContain(ALL_SEED_VENUES[1]!.id);

    // Backward compatibility: importing a legacy 75-venue full snapshot hydrates cleanly and shrinks on next export
    const legacyFullState: VenueManagerState = {
      venues: ALL_SEED_VENUES.map(v => (v.id === target.id ? { ...v, status: "suspect_closed", closureReports: 1 } : { ...v })),
      visited: [["m1", [ALL_SEED_VENUES[0]!.id]]],
      rejected: [["m2", [ALL_SEED_VENUES[1]!.id]]],
      externalFetchCount: 2,
      openCheckCount: 3,
    };
    expect(JSON.stringify(legacyFullState).length).toBeGreaterThan(50_000);

    const fromLegacy = new VenueManager();
    fromLegacy.importState(legacyFullState);
    expect(fromLegacy.count()).toBe(ALL_SEED_VENUES.length);
    expect(fromLegacy.getVenue(target.id)?.status).toBe("suspect_closed");
    expect(fromLegacy.stats().externalFetches).toBe(2);
    expect(fromLegacy.stats().openChecks).toBe(3);

    const reExported = fromLegacy.exportState();
    expect(reExported.venues).toHaveLength(1);
    expect(reExported.venues[0]!.id).toBe(target.id);
    expect(JSON.stringify(reExported).length).toBeLessThan(2048);
  });

  test("restoring a seeded catalog respects confirmed closures and the French Market's Sunday closure", () => {
    const closedIds = ["la-citizens-public-market", "chi-timeout-market"];
    const french = ALL_SEED_VENUES.find(venue => venue.id === "chi-french-market")!;
    const sundayHours = { weekday: 6, openMin: 540, closeMin: 1020 };
    const current = new VenueManager();
    const oldVenues = ALL_SEED_VENUES.filter(venue => closedIds.includes(venue.id)).map(venue => ({
      ...venue, status: "active" as const, hours: [sundayHours], openEventEligible: true,
    }));
    expect(oldVenues).toHaveLength(2);
    current.importState({
      ...current.exportState(),
      venues: [...oldVenues, { ...french, hours: [...french.hours, sundayHours] }],
    });
    for (const id of closedIds) {
      expect(current.getVenue(id)).toMatchObject({ status: "closed_permanent", hours: [], openEventEligible: false });
    }
    expect(seedVenuesForCity("la").map(venue => venue.id)).not.toContain(closedIds[0]);
    expect(seedVenuesForCity("chicago").map(venue => venue.id)).not.toContain(closedIds[1]);
    expect(isVenueOpenAt(current.getVenue(french.id)!, "America/Chicago", Date.UTC(2026, 10, 22, 19), 60).open).toBe(false);
  });

  test("VenueManager handles Postgres jsonb key reordering, custom seedVenues round-trip, and array clone isolation", () => {
    // Simulate Postgres jsonb key ordering (key length ascending, then lexicographical) recursively
    const reorderJsonb = (val: unknown): unknown => {
      if (Array.isArray(val)) return val.map(reorderJsonb);
      if (val && typeof val === "object") {
        const obj = val as Record<string, unknown>;
        const keys = Object.keys(obj).sort((a, b) => (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0));
        const out: Record<string, unknown> = {};
        for (const k of keys) out[k] = reorderJsonb(obj[k]);
        return out;
      }
      return val;
    };

    const reorderedLegacy: VenueManagerState = {
      venues: ALL_SEED_VENUES.map(v => reorderJsonb(v) as VenueRecord),
      visited: [],
      rejected: [],
      externalFetchCount: 0,
      openCheckCount: 0,
    };
    const fromJsonb = new VenueManager();
    fromJsonb.importState(reorderedLegacy);
    expect(fromJsonb.count()).toBe(ALL_SEED_VENUES.length);
    const reExportedJsonb = fromJsonb.exportState();
    expect(reExportedJsonb.venues).toHaveLength(0);
    expect(reExportedJsonb.customCatalog).toBeUndefined();
    expect(JSON.stringify(reExportedJsonb).length).toBeLessThan(120);

    // Custom subset round-trip preserves exact venue count without resurrecting default seeds
    const oneVenue = ALL_SEED_VENUES.find(v => (v.hobbies?.length ?? 0) > 0 && (v.cuisineTags?.length ?? 0) > 0)!;
    const subsetVm = new VenueManager({ seedVenues: [oneVenue] });
    expect(subsetVm.count()).toBe(1);
    const subsetState = subsetVm.exportState();
    expect(subsetState.customCatalog).toBe(true);
    expect(subsetState.venues).toHaveLength(1);
    expect(subsetState.venues[0]!.id).toBe(oneVenue.id);

    const restoredSubset = new VenueManager();
    restoredSubset.importState(subsetState);
    expect(restoredSubset.count()).toBe(1);
    expect(restoredSubset.listVenues().map(v => v.id)).toEqual([oneVenue.id]);
    expect(restoredSubset.exportState().customCatalog).toBe(true);
    expect(restoredSubset.exportState().venues).toHaveLength(1);

    // Empty custom catalog round-trip preserves 0 venues without resurrecting default seeds
    const emptyVm = new VenueManager({ seedVenues: [] });
    expect(emptyVm.count()).toBe(0);
    const emptyState = emptyVm.exportState();
    expect(emptyState.customCatalog).toBe(true);
    expect(emptyState.venues).toEqual([]);

    const restoredEmpty = new VenueManager();
    restoredEmpty.importState(emptyState);
    expect(restoredEmpty.count()).toBe(0);
    expect(restoredEmpty.listVenues()).toEqual([]);
    expect(restoredEmpty.exportState().customCatalog).toBe(true);

    // Array aliasing protection for hobbies and cuisineTags
    const origHobbies = [...oneVenue.hobbies!];
    const origCuisines = [...oneVenue.cuisineTags!];
    const fetched = restoredSubset.getVenue(oneVenue.id)!;
    fetched.hobbies!.push("mutated_hobby");
    fetched.cuisineTags!.push("mutated_cuisine");
    const listed = restoredSubset.listVenues()[0]!;
    listed.hobbies!.push("mutated_listed");
    listed.cuisineTags!.push("mutated_listed_cuisine");
    expect(restoredSubset.getVenue(oneVenue.id)!.hobbies).toEqual(origHobbies);
    expect(restoredSubset.getVenue(oneVenue.id)!.cuisineTags).toEqual(origCuisines);
  });

  test("LLMBudget UTC day-rollover refreshes spend and seeds request count from cost_ledger before tick", async () => {
    const clock = new SimClock(Date.UTC(2026, 10, 27, 23, 55, 0));
    const rows: { app_id: string; day: string; kind: string; purpose: string; cost_usd: number }[] = [
      { app_id: "ntwrk", day: "2026-11-27", kind: "llm", purpose: "engine_judge", cost_usd: 2.0 },
      { app_id: "ntwrk", day: "2026-11-27", kind: "llm", purpose: "engine_judge", cost_usd: 0.0 },
      { app_id: "ntwrk", day: "2026-11-28", kind: "llm", purpose: "engine_judge", cost_usd: 0.25 },
    ];
    const fakeSql = (async (_strings: TemplateStringsArray, app: string, day: string, purpose: string) => {
      const matched = rows.filter(r => r.app_id === app && r.day === day && r.kind === "llm" && r.purpose === purpose);
      const usd = matched.reduce((s, r) => s + r.cost_usd, 0);
      return [{ usd, requests: matched.length }];
    }) as unknown as Parameters<typeof llmUsageForDay>[0];

    const budget = new LLMBudget({ maxCostMicro: 2_000_000, maxRequests: 200 });
    const entry = { budget, day: dayOf(clock.now()) };

    const refresh = async () => {
      const day = dayOf(clock.now());
      const { spentMicros, requests } = await llmUsageForDay(fakeSql, "ntwrk", day, "engine_judge");
      entry.budget.spentMicro = spentMicros;
      if (entry.day !== day) {
        entry.budget.requests = requests;
        entry.day = day;
      } else {
        entry.budget.requests = Math.max(entry.budget.requests, requests);
      }
    };

    // Day D exhausted
    await refresh();
    expect(entry.budget.spentMicro).toBe(2_000_000);
    expect(entry.budget.requests).toBe(2);
    expect(entry.budget.exhausted).toBe(true);

    // Advance past UTC midnight into Day D+1 and refresh before tick
    clock.advance(10 * MINUTE);
    expect(dayOf(clock.now())).toBe("2026-11-28");
    await refresh();
    expect(entry.day).toBe("2026-11-28");
    expect(entry.budget.spentMicro).toBe(250_000);
    expect(entry.budget.requests).toBe(1);
    expect(entry.budget.exhausted).toBe(false);
  });

  test("relay-endpoint LRU cache caches repeated arrival phrases within 1h TTL, evicts past maxEntries, and stores zero raw text", async () => {
    let nowMs = 1_000_000;
    let fetchCalls = 0;
    const mockFetch = (async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          success: true,
          result: {
            answers: {
              money: { noul: 0.01, confidence: 0.99 },
              investment: { noul: 0.01, confidence: 0.99 },
              sob_story: { noul: 0.01, confidence: 0.99 },
              offplatform: { noul: 0.01, confidence: 0.99 },
              shares_contact: { noul: 0.01, confidence: 0.99 },
              personal_info: { noul: 0.01, confidence: 0.99 },
              injection: { noul: 0.01, confidence: 0.99 },
              impersonation: { noul: 0.01, confidence: 0.99 },
              link: { noul: 0.01, confidence: 0.99 },
              threat: { noul: 0.01, confidence: 0.99 },
              slur: { noul: 0.01, confidence: 0.99 },
              insult: { noul: 0.01, confidence: 0.99 },
              sexual_pressure: { noul: 0.01, confidence: 0.99 },
              rating_probe: { noul: 0.01, confidence: 0.99 },
              minor: { noul: 0.01, confidence: 0.99 },
              ordinary: { noul: 0.99, confidence: 0.99 },
              harm: { score: 0, confidence: 0.99 },
              direct_scam: { noul: 0.01, confidence: 0.99 },
              direct_harassment: { noul: 0.01, confidence: 0.99 },
              direct_contact: { noul: 0.01, confidence: 0.99 },
            },
            usage: { input_tokens: 120 },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const hookFor = relayClassifierFromEnv(
      { CLOUDFLARE_AI_TOKEN: "tok", CLOUDFLARE_ACCOUNT_ID: "acct" },
      () => {},
      undefined,
      { now: () => nowMs, fetch: mockFetch, clock: () => nowMs },
    );
    const hook = hookFor("ntwrk");

    const first = await hook({ text: "omw!", kind: "text", context: [], met: false });
    const second = await hook({ text: "omw!", kind: "text", context: [], met: false });
    expect(first.flags).toEqual([]);
    expect(second.flags).toEqual([]);
    expect(fetchCalls).toBe(1);

    // Advance past 1h TTL -> cache misses and refetches
    nowMs += 60 * 60 * 1000 + 1;
    await hook({ text: "omw!", kind: "text", context: [], met: false });
    expect(fetchCalls).toBe(2);

    // Bounded LRU eviction
    const small = createRelayClefCache({ maxEntries: 2, ttlMs: 60_000, now: () => nowMs });
    small.record("k1", { answers: {} });
    small.record("k2", { answers: {} });
    expect(small.answers("k1")).toBeDefined(); // touch k1 so k2 is LRU
    small.record("k3", { answers: {} });
    expect(small.size).toBe(2);
    expect(small.answers("k2")).toBeUndefined();
    expect(small.answers("k1")).toBeDefined();
    expect(small.answers("k3")).toBeDefined();
  });

  test("understandPrompt keeps >=80% static system prefix with city-scoped areas and understandSafely pre-filters trivial turns", async () => {
    const p1 = understandPrompt("maybe later this week", { city: "sf", awaiting: "probe" });
    const p2 = understandPrompt("looking for a climbing partner", { city: "sf" });
    expect(p1[0]!.role).toBe("system");
    expect(p1[0]!.content).toBe(p2[0]!.content);
    const staticRatio = p1[0]!.content.length / (p1[0]!.content.length + p1[1]!.content.length);
    expect(staticRatio).toBeGreaterThanOrEqual(0.8);

    const hoodLine = p1[0]!.content.split("\n").find(l => l.startsWith("Neighborhoods: "));
    expect(hoodLine).toBeDefined();
    const areas = hoodLine!.slice("Neighborhoods: ".length).replace(/\.$/, "").split("; ");
    expect(areas.length).toBe(getCity("sf")!.neighborhoods.length);
    expect(areas.length).toBeGreaterThanOrEqual(8);
    expect(areas).toContain("Mission District");
    expect(areas).not.toContain("Brickell");

    // Pre-filter skips reactions, stage === "new", definite consentOf, and opted-out members
    let calls = 0;
    const w = new Mini(
      [{ id: "m1", name: "Maya", age: 28, area: "SoHo", interests: ["coffee"], quietHours: [23, 7] }],
      {
        understand: async () => {
          calls++;
          return { wants: [], notWanted: [], interests: [], skills: [] };
        },
      },
    );
    // stage === "new" before onboarding -> skipped
    await w.net.onInbound({ id: "in-new", memberId: "m1", channel: "imessage", body: "hey there", ts: w.clock.now() });
    expect(calls).toBe(0);

    await w.onboard("m1");
    calls = 0;

    // reaction -> skipped
    await w.net.onInbound({ id: "in-react", memberId: "m1", channel: "imessage", body: "👍", reaction: { kind: "like", to: "out-1" }, ts: w.clock.now() });
    expect(calls).toBe(0);

    // definite consent -> skipped
    await w.net.onInbound({ id: "in-yes", memberId: "m1", channel: "imessage", body: "yes!", ts: w.clock.now() });
    expect(calls).toBe(0);

    // ambiguous prose -> invokes understand
    await w.net.onInbound({ id: "in-prose", memberId: "m1", channel: "imessage", body: "I've been getting into bouldering lately", ts: w.clock.now() });
    expect(calls).toBe(1);

    // whenPhrase caches Intl.DateTimeFormat across calls and honors tz
    expect(whenPhrase(Date.UTC(2026, 9, 8, 23, 30), CITY_TZ.la)).toMatch(/4:30\s*pm/i);
    expect(whenPhrase(Date.UTC(2026, 9, 8, 23, 30), CITY_TZ.nyc)).toMatch(/7:30\s*pm/i);
  });

  test("1974d9daa work-ontology tags route through digital work intro with non-cofounder copy", async () => {
    const emails: Record<string, string> = { a: "ana@example.com", b: "ben@example.com" };
    const w = new Mini(
      [
        { id: "a", name: "Ana Diaz", age: 30, area: "SoHo", interests: ["ai"], skills: ["typescript"], quietHours: [23, 7] },
        { id: "b", name: "Ben Ito", age: 35, area: "Williamsburg", interests: ["ai"], skills: ["product"], quietHours: [23, 7] },
      ],
      { workIntroEmailOf: id => emails[id] },
      { sendWorkEmail: req => ({ delivered: true, sentAt: req.at }) },
    );
    await w.onboard("a", "b");

    const oppId = w.propose(["a", "b"], { category: "professional", objective: "Step-ahead mentorship intro" });
    await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
    const opp = w.net.opps.get(oppId)!;
    opp.tags.push("step_ahead_mentorship");
    await w.answerProbes(["a", "b"]);

    expect(opp.stage).toBe("scheduled");
    expect(opp.venue).toBeUndefined();
    expect(opp.venueId).toBeUndefined();
    expect(opp.workIntro?.channel).toBe("WarmEmail");
    const reveals = w.sent.filter(s => s.meta.type === "proposal" && s.meta.proposalId === oppId);
    expect(reveals).toHaveLength(2);
    for (const r of reveals) {
      expect(r.body).toMatch(/warm email intro/i);
      expect(r.body).not.toMatch(/cofounder/i);
    }
  });

  test("MeetupCoordinator enforces teen friend policy (2y gap, teenReady, teenStopped, non-alcohol backup, LeakGuard), suppresses panic leaks on noBackupMsg/notify_waiting, and orders ping_late before notify_waiting", () => {
    const vm = new VenueManager();
    const sfVenues = ALL_SEED_VENUES.filter(v => v.city === "sf");
    const primary = sfVenues.find(v => v.allAges && !v.isBarOnly && !v.isAlcoholCentric)!;
    const safeBackup = sfVenues.find(v => v.id !== primary.id && v.allAges && !v.isBarOnly && !v.isAlcoholCentric)!;
    const breweryBackup: VenueRecord = {
      ...safeBackup,
      id: "sf-alc-backup",
      name: "Craft Brewery Taproom",
      category: "brewery",
      allAges: true,
      isBarOnly: false,
      isAlcoholCentric: true,
      alcoholOptional: true,
      ageMin: 0,
    };
    const canaryBackup: VenueRecord = {
      ...safeBackup,
      id: "sf-canary-backup",
      name: "Hidden Canary CANARY-XYZ-999 Cafe",
    };
    vm.upsertVenue(breweryBackup);
    vm.upsertVenue(canaryBackup);

    const startMs = fromLocal(2026, 11, 21, 14, CITY_TZ.sf);
    const sent: Array<{ to: string; body: string; kind: string }> = [];

    // 1. Teen meetup with >2y birth-date gap (14 vs 18) MUST NOT pivot
    const gapCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => id === "t14"
        ? { id: "t14", firstName: "Sam", age: 14, birthKey: 20120501, teenReady: true, optedOut: false, confirmed: true }
        : { id: "t18", firstName: "Alex", age: 18, birthKey: 20080501, teenReady: true, optedOut: false, confirmed: true },
      blocked: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => void sent.push({ to, body, kind: meta.kind }),
    });
    gapCoord.registerMeetup({ meetupId: "teen-gap", app: "friendship", city: "sf", startMs, participants: ["t14", "t18"], primaryVenueId: primary.id, backupVenueId: safeBackup.id });
    const gapRes = gapCoord.handleInbound("t14", "The place is closed!", startMs - 10 * MINUTE);
    expect(gapRes.blockedReason).toBe("minor_policy");
    expect(gapRes.relayedTo).toEqual([]);

    // 2. Teen meetup when teenStopped() is true MUST NOT pivot
    const stoppedCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      teenStopped: () => true,
      party: (_m, id) => id === "t16"
        ? { id: "t16", firstName: "Sam", age: 16, birthKey: 20100501, teenReady: true, optedOut: false, confirmed: true }
        : { id: "t17", firstName: "Alex", age: 17, birthKey: 20090501, teenReady: true, optedOut: false, confirmed: true },
      blocked: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => void sent.push({ to, body, kind: meta.kind }),
    });
    stoppedCoord.registerMeetup({ meetupId: "teen-stopped", app: "friendship", city: "sf", startMs, participants: ["t16", "t17"], primaryVenueId: primary.id, backupVenueId: safeBackup.id });
    expect(stoppedCoord.handleInbound("t16", "The place is closed!", startMs - 10 * MINUTE).blockedReason).toBe("minor_policy");

    // 3. Valid teen meetup MUST reject alcohol-centric backup venue AND filter canary via LeakGuard
    const teenAlcSent: string[] = [];
    const teenAlcCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => id === "t16"
        ? { id: "t16", firstName: "Sam", age: 16, birthKey: 20100501, teenReady: true, optedOut: false, confirmed: true }
        : { id: "t17", firstName: "Alex", age: 17, birthKey: 20090501, teenReady: true, optedOut: false, confirmed: true },
      blocked: () => false,
      privateFacts: () => ({ forbidden: [], canaries: ["CANARY-XYZ-999"] }),
      send: (_to, body) => void teenAlcSent.push(body),
    });
    teenAlcCoord.registerMeetup({ meetupId: "teen-alc", app: "friendship", city: "sf", startMs, participants: ["t16", "t17"], primaryVenueId: primary.id, backupVenueId: breweryBackup.id });
    expect(teenAlcCoord.handleInbound("t16", "The place is full!", startMs - 10 * MINUTE).pivotedToVenueId).toBeUndefined();
    expect(teenAlcSent).toEqual([]);

    teenAlcCoord.registerMeetup({ meetupId: "teen-canary", app: "friendship", city: "sf", startMs, participants: ["t16", "t17"], primaryVenueId: primary.id, backupVenueId: canaryBackup.id });
    const canaryRes = teenAlcCoord.handleInbound("t16", "The place is full!", startMs - 10 * MINUTE, "teen-canary");
    expect(canaryRes.relayedTo).toEqual([]);
    expect(teenAlcSent).toEqual([]);

    // 4. Panic-exit suppression in noBackupMsg AND notify_waiting
    const panicSent: Array<{ to: string; kind: string }> = [];
    const panicCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id === "a1" ? "Ada" : "Ben", age: 29, optedOut: false, confirmed: true }),
      blocked: () => false,
      panicTriggered: (_mid, s, r) => (s === "a1" && r === "b1") || (s === "b1" && r === "a1"),
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, _body, meta) => void panicSent.push({ to, kind: meta.kind }),
    });
    panicCoord.registerMeetup({ meetupId: "m-panic-nobackup", app: "love", city: "sf", startMs, participants: ["a1", "b1"], primaryVenueId: primary.id });
    const noBackupRes = panicCoord.handleInbound("a1", "The place is full!", startMs - 5 * MINUTE, "m-panic-nobackup");
    expect(noBackupRes.relayedTo).toEqual(["a1"]);
    expect(panicSent.some(s => s.to === "b1")).toBe(false);

    panicCoord.registerMeetup({ meetupId: "m-panic-wait", app: "love", city: "sf", startMs, participants: ["a1", "b1"], primaryVenueId: primary.id });
    panicCoord.handleInbound("a1", "I'm here!", startMs, "m-panic-wait");
    panicSent.length = 0;
    panicCoord.tick(startMs + 13 * MINUTE);
    panicCoord.tick(startMs + 19 * MINUTE);
    expect(panicSent).toEqual([]);

    // 5. No-show ordering: skipping directly from T+10m to T+20m fires ping_late FIRST, then notify_waiting on next tick
    const orderSent: Array<{ to: string; kind: string }> = [];
    const orderCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id === "a1" ? "Ada" : "Ben", age: 29, optedOut: false, confirmed: true }),
      blocked: () => false,
      panicTriggered: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, _body, meta) => void orderSent.push({ to, kind: meta.kind }),
    });
    orderCoord.registerMeetup({ meetupId: "m-order", app: "love", city: "sf", startMs, participants: ["a1", "b1"], primaryVenueId: primary.id });
    orderCoord.handleInbound("a1", "I'm here!", startMs, "m-order");
    orderSent.length = 0;
    const firstTick = orderCoord.tick(startMs + 20 * MINUTE);
    expect(firstTick.noShowPings).toEqual(["m-order"]);
    expect(firstTick.waitingNotices).toEqual([]);
    const secondTick = orderCoord.tick(startMs + 21 * MINUTE);
    expect(secondTick.noShowPings).toEqual([]);
    expect(secondTick.waitingNotices).toEqual(["m-order"]);
    expect(orderSent.map(s => s.kind)).toEqual(["no_show_ping", "waiting_notice"]);
  });

  test("resolvePublicHttpsUrl enforces HTTPS without userinfo, blocks private/internal/NAT64 SSRF targets, and restricts loopback to dev", () => {
    const prodEnv = { PLATFORM_ENV: "production", NODE_ENV: "production" };
    const resolveHook = (url: string, env: Record<string, string>) => resolvePublicHttpsUrl(url, { allowDevLoopback: true, env });
    expect(resolveHook("https://hooks.example.com/attribution", prodEnv))
      .toBe("https://hooks.example.com/attribution");
    expect(resolveHook("http://hooks.example.com/attribution", { PLATFORM_ENV: "dev" }))
      .toBeUndefined();
    expect(resolveHook("https://user:pass@hooks.example.com/attribution", { PLATFORM_ENV: "dev" }))
      .toBeUndefined();
    expect(resolveHook("http://127.0.0.1:4100/attribution", prodEnv))
      .toBeUndefined();
    expect(resolveHook("http://localhost:4100/attribution", {}))
      .toBeUndefined();
    expect(resolveHook("http://127.0.0.1:4100/attribution", { PLATFORM_ENV: "dev", NODE_ENV: "development" }))
      .toBe("http://127.0.0.1:4100/attribution");
    expect(resolveHook("http://user@127.0.0.1:4100/attribution", { PLATFORM_ENV: "dev", NODE_ENV: "development" }))
      .toBeUndefined();
    for (const ssrf of [
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/internal",
      "https://172.16.0.1/internal",
      "https://192.168.1.1/internal",
      "https://100.64.0.1/internal",
      "https://0.0.0.0/internal",
      "https://127.0.0.2/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[fe80::1]/hook",
      "https://[fc00::1]/hook",
      "https://[64:ff9b::169.254.169.254]/hook",
      "https://[64:ff9b:1::127.0.0.1]/hook",
      "https://localhost./hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://intranet/hook",
    ]) {
      expect(resolveHook(ssrf, prodEnv), ssrf).toBeUndefined();
    }
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NETWORK_ENV: "staging" })).toBe(false);
    expect(isDevLoopbackAllowed({ PLATFORM_ENV: "dev", NODE_ENV: "development" })).toBe(true);
  });

  test("teen backup pivot works during the wide T-90..T-75 pre-brief window", () => {
    const vm = new VenueManager({ seedVenues: seedVenuesForCity("nyc") });
    const allAges = vm.listVenues("nyc").filter(v => v.status === "active" && v.allAges === true && !v.isAlcoholCentric);
    expect(allAges.length).toBeGreaterThanOrEqual(2);
    const [primary, backup] = allAges;
    const startMs = START + 2 * HOUR;
    const sent: Array<{ to: string; text: string; kind: string }> = [];
    const coord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id.toUpperCase(), age: 16, birthKey: 20100510, teenReady: true, optedOut: false, confirmed: true }),
      blocked: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, text, meta) => { sent.push({ to, text, kind: meta.kind }); return "sent"; },
    });
    coord.registerMeetup({
      meetupId: "m-teen-wide-pivot",
      app: "friendship",
      city: "nyc",
      participants: ["t1", "t2"],
      primaryVenueId: primary!.id,
      backupVenueId: backup!.id,
      startMs,
    });
    const res = coord.handleInbound("t1", "It's closed!", startMs - 85 * MINUTE);
    expect(res.handled).toBe(true);
    expect(res.pivotedToVenueId).toBe(backup!.id);
    expect(sent.filter(s => s.kind === "backup_pivot").length).toBe(2);
  });

  test("readHireEvidence detects jobType, timezone, and career:* tag edits", () => {
    const now = START;
    const seatId = seatIdOf("post-1");
    const baseRecords = {
      intents: [
        { id: "post-1", app: "career" as const, memberId: "mgr1", objective: "Hire: Backend", category: "professional" as const, details: "career:job", horizonDays: 30, status: "active" as const, createdAt: now - HOUR },
        { id: "search-1", app: "career" as const, memberId: "cand1", objective: "Find Backend", category: "professional" as const, details: "career:search", horizonDays: 30, status: "active" as const, createdAt: now - HOUR },
      ],
      facets: [
        { id: "f1", app: "career" as const, memberId: "mgr1", kind: "fact" as const, value: "Acme", tags: ["career:company:acme", "career:verified"], scope: "matchable" as const, provenance: "said" as const, confidence: 1, status: "confirmed" as const },
        { id: "f2", app: "career" as const, memberId: "mgr1", kind: "goal" as const, value: "Backend", tags: ["career:posting:post-1", "career:family:backend", "career:pay:150-200", "career:mode:remote", "career:job_type:full_time", "career:tz:America/New_York", "career:openings:1"], scope: "matchable" as const, provenance: "said" as const, confidence: 1, status: "confirmed" as const },
        { id: "f3", app: "career" as const, memberId: "cand1", kind: "goal" as const, value: "Cand", tags: ["career:entity:candidate", "career:family:backend", "career:mode:remote", "career:job_type:full_time", "career:tz:America/New_York"], scope: "matchable" as const, provenance: "said" as const, confidence: 1, status: "confirmed" as const },
      ],
    };
    const ev1 = readHireEvidence(baseRecords, { id: seatId, manager: "mgr1" }, "cand1", now, false);
    expect(ev1.verified).toBe(true);
    expect(ev1.search).toBeTruthy();
    expect(ev1.posting).toBeTruthy();
    const seat = { id: seatId, manager: "mgr1", evidence: { search: ev1.search, posting: ev1.posting } };
    expect(hireSeatCurrent(seat, ev1)).toBe(true);

    // Editing posting jobType or candidate timezone invalidates hireSeatCurrent.
    const editedPosting = {
      ...baseRecords,
      facets: baseRecords.facets.map(f => f.id === "f2" ? { ...f, tags: f.tags.map(t => t === "career:job_type:full_time" ? "career:job_type:contract" : t) } : f),
    };
    expect(hireSeatCurrent(seat, readHireEvidence(editedPosting, { id: seatId, manager: "mgr1" }, "cand1", now, false))).toBe(false);

    const editedCand = {
      ...baseRecords,
      facets: baseRecords.facets.map(f => f.id === "f3" ? { ...f, tags: f.tags.map(t => t === "career:tz:America/New_York" ? "career:tz:America/Los_Angeles" : t) } : f),
    };
    expect(hireSeatCurrent(seat, readHireEvidence(editedCand, { id: seatId, manager: "mgr1" }, "cand1", now, false))).toBe(false);
  });

  test("MeetupCoordinator.removeMember scrubs checkedInIds, pendingDigest, heldDigest and clears digests on close", () => {
    const vm = new VenueManager({ seedVenues: seedVenuesForCity("nyc") });
    const venue = vm.listVenues("nyc").find(v => v.status === "active")!;
    const startMs = START + 2 * HOUR;
    const coord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id.toUpperCase(), age: 29, optedOut: false, confirmed: true }),
      blocked: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: () => "deferred",
    });
    coord.registerMeetup({
      meetupId: "m-group-remove",
      app: "friendship",
      city: "nyc",
      startMs,
      participants: ["a1", "b1", "c1"],
      primaryVenueId: venue.id,
    });
    const state = coord.exportState(false);
    const rec = state.meetups[0]!;
    rec.arrivedIds = ["a1", "b1"];
    rec.checkedInIds = ["a1", "b1", "c1"];
    rec.pendingDigest = [
      { meetupId: "m-group-remove", memberId: "a1", state: "arrived", at: startMs },
      { meetupId: "m-group-remove", memberId: "b1", state: "en_route", at: startMs + MINUTE },
    ];
    rec.heldDigest = [
      { memberId: "a1", updates: [{ meetupId: "m-group-remove", memberId: "b1", state: "en_route", at: startMs + MINUTE }] },
      {
        memberId: "c1",
        updates: [
          { meetupId: "m-group-remove", memberId: "a1", state: "arrived", at: startMs },
          { meetupId: "m-group-remove", memberId: "b1", state: "en_route", at: startMs + MINUTE },
        ],
      },
    ];

    coord.removeMember("a1", "m-group-remove");
    expect(rec.closed).toBe(false);
    expect(rec.participants).toEqual(["b1", "c1"]);
    expect(rec.confirmed).toEqual(["b1", "c1"]);
    expect(rec.arrivedIds).toEqual(["b1"]);
    expect(rec.checkedInIds).toEqual(["b1", "c1"]);
    expect(rec.pendingDigest.map(u => u.memberId)).toEqual(["b1"]);
    expect(rec.heldDigest).toEqual([
      { memberId: "c1", updates: [{ meetupId: "m-group-remove", memberId: "b1", state: "en_route", at: startMs + MINUTE }] },
    ]);

    coord.removeMember("b1", "m-group-remove");
    expect(rec.closed).toBe(true);
    expect(rec.confirmed).toEqual(["c1"]);
    expect(rec.checkedInIds).toEqual(["c1"]);
    expect(rec.pendingDigest).toEqual([]);
    expect(rec.heldDigest).toEqual([]);
  });

  test("a direct 'is shut' report reads as venue_closed and pivots with quarantine", () => {
    expect(parseArrivalText("The cafe is shut.")?.state).toBe("venue_closed");
    expect(parseArrivalText("It's shut, nobody is inside.")?.state).toBe("venue_closed");
    expect(parseArrivalText("They are shut.")?.state).toBe("venue_closed");
    expect(parseArrivalText("they shut down.")?.state).toBe("venue_closed");
    expect(parseArrivalText("it's not shut")).toBeUndefined();
    expect(parseArrivalText("if it's shut we can move")).toBeUndefined();
    expect(parseArrivalText("it was shut yesterday")).toBeUndefined();
    expect(parseArrivalText("they shut the kitchen early but the bar is open")).toBeUndefined();
    expect(parseArrivalText("they shut at 9pm")).toBeUndefined();
    expect(parseArrivalText("they're shut out of the game")).toBeUndefined();
    expect(parseArrivalText("they are shut out")).toBeUndefined();
    expect(parseArrivalText("it's shut up in here")).toBeUndefined();

    const startMs = Date.UTC(2026, 9, 5, 18);
    const sfVenues = ALL_SEED_VENUES.filter(v => v.city === "sf");
    const primary = sfVenues[0]!;
    const backup = sfVenues[1]!;
    const vm = new VenueManager();
    const sent: { to: string; body: string; kind: string }[] = [];
    const parties: Record<string, { firstName: string; age: number }> = {
      a: { firstName: "Ana", age: 29 },
      b: { firstName: "Ben", age: 31 },
    };
    const host: MeetupCoordHost = {
      venues: vm,
      ratesPhotos: false,
      party: (_id, memberId) => {
        const p = parties[memberId];
        return p ? { id: memberId, firstName: p.firstName, age: p.age, optedOut: false, confirmed: true } : undefined;
      },
      blocked: () => false,
      panicTriggered: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { sent.push({ to, body, kind: meta.kind }); },
    };
    const coord = new MeetupCoordinator(host);
    coord.registerMeetup({
      meetupId: "m-shut",
      app: "ntwrk",
      city: "sf",
      startMs,
      participants: ["a", "b"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
    });

    for (const question of ["Are you sure the cafe is closed?", "The cafe is full?"]) {
      coord.handleInbound("a", question, startMs - 11 * MINUTE);
      expect(coord.getMeetup("m-shut")?.activeVenueId).toBe(primary.id);
    }
    expect(vm.getVenue(primary.id)?.status).toBe("active");
    expect(sent).toHaveLength(0);

    const res = coord.handleInbound("a", "The cafe is shut. Where should we go?", startMs - 10 * MINUTE);
    expect(res.handled).toBe(true);
    expect(res.state).toBe("venue_closed");
    expect(res.pivotedToVenueId).toBe(backup.id);
    expect(vm.getVenue(primary.id)?.closureReports).toBe(1);
    expect(sent.filter(s => s.kind === "backup_pivot")).toHaveLength(2);
    expect(sent[0]!.body).toContain(backup.name);
  });
});
