import { describe, expect, test } from "vitest";
import { ALL_SEED_VENUES, fromLocal, MINUTE } from "@thenetwork/core";
import { MeetupCoordinator, type MeetupCoordHost, type MeetupPartyInfo } from "../src/meetup-coord.ts";
import { tzForCity } from "../src/outreach.ts";
import { VenueManager } from "../src/venue-manager.ts";

const START = fromLocal(2026, 11, 21, 14, tzForCity("nyc"));

function nycAllAgesVenues() {
  const list = ALL_SEED_VENUES.filter(v => v.city === "nyc" && v.allAges && !v.isBarOnly && !v.isAlcoholCentric);
  if (list.length < 2) throw new Error("expected at least two NYC all-ages seed venues");
  return { primary: list[0]!, backup: list[1]! };
}

describe("MeetupCoordinator panic, directional block, opted-out sender, and self-pivot guards", () => {
  test("tick suppresses adult and teen pre_brief reminders when panic is active or all counterparts are blocked", () => {
    const vm = new VenueManager();
    const { primary: cafe } = nycAllAgesVenues();

    // 1. Adult 1:1 with directional panic (victim b1 panicked against a1)
    const adultSent: Array<{ to: string; body: string; kind: string }> = [];
    const adultCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id === "a1" ? "Ada" : "Ben", age: 29, optedOut: false, confirmed: true }),
      blocked: () => false,
      panicTriggered: (_m, s, r) => s === "b1" && r === "a1",
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { adultSent.push({ to, body, kind: meta.kind }); },
    });
    adultCoord.registerMeetup({ meetupId: "m-adult-panic", app: "love", city: "nyc", startMs: START, participants: ["a1", "b1"], primaryVenueId: cafe.id });
    adultCoord.tick(START - 60 * MINUTE);
    expect(adultSent.filter(s => s.kind === "pre_brief")).toEqual([]);

    // 2. Adult 1:1 with directional block (b1 blocked a1)
    const blockedSent: Array<{ to: string; body: string; kind: string }> = [];
    const blockedCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id === "a1" ? "Ada" : "Ben", age: 29, optedOut: false, confirmed: true }),
      blocked: (a, b) => a === "b1" && b === "a1",
      panicTriggered: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { blockedSent.push({ to, body, kind: meta.kind }); },
    });
    blockedCoord.registerMeetup({ meetupId: "m-adult-block", app: "friendship", city: "nyc", startMs: START, participants: ["a1", "b1"], primaryVenueId: cafe.id });
    blockedCoord.tick(START - 60 * MINUTE);
    expect(blockedSent.filter(s => s.kind === "pre_brief")).toEqual([]);

    // 3. Teen-only friendship meetup with panic active
    const teenSent: Array<{ to: string; body: string; kind: string }> = [];
    const teenCoord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => id === "t1"
        ? { id: "t1", firstName: "Sam", age: 16, birthKey: 20100501, teenReady: true, optedOut: false, confirmed: true }
        : { id: "t2", firstName: "Alex", age: 17, birthKey: 20090501, teenReady: true, optedOut: false, confirmed: true },
      blocked: () => false,
      panicTriggered: (_m, s, r) => s === "t2" && r === "t1",
      teenFriendRosterAllowed: () => true,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { teenSent.push({ to, body, kind: meta.kind }); },
    });
    teenCoord.registerMeetup({ meetupId: "m-teen-panic", app: "friendship", city: "nyc", startMs: START, participants: ["t1", "t2"], primaryVenueId: cafe.id });
    teenCoord.tick(START - 60 * MINUTE);
    expect(teenSent.filter(s => s.kind === "pre_brief")).toEqual([]);
  });

  test("arrival relays and group digests honor directional panicTriggered and directional blocked", () => {
    const vm = new VenueManager();
    const { primary: cafe } = nycAllAgesVenues();

    // 1:1 directional panic: victim b1 triggered panic against a1 -> a1's arrival MUST NOT relay to b1
    const sent1v1: Array<{ to: string; body: string; kind: string }> = [];
    const coord1v1 = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id === "a1" ? "Ada" : "Ben", age: 29, optedOut: false, confirmed: true }),
      blocked: () => false,
      panicTriggered: (_m, s, r) => s === "b1" && r === "a1",
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { sent1v1.push({ to, body, kind: meta.kind }); },
    });
    coord1v1.registerMeetup({ meetupId: "m-dir-panic", app: "love", city: "nyc", startMs: START, participants: ["a1", "b1"], primaryVenueId: cafe.id });
    const res1v1 = coord1v1.handleInbound("a1", "I'm here by the entrance!", START - 5 * MINUTE, "m-dir-panic");
    expect(res1v1.relayedTo).toEqual([]);
    expect(res1v1.blockedReason).toBe("panic_triggered");
    expect(sent1v1.filter(s => s.to === "b1")).toEqual([]);

    // Group digest directional panic + directional block:
    // b1 panicked against a1; c1 blocked a1; d1 is unaffected -> only d1 receives a1's digest update
    const sentGrp: Array<{ to: string; body: string; kind: string }> = [];
    const coordGrp = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id.toUpperCase(), age: 29, optedOut: false, confirmed: true }),
      blocked: (a, b) => a === "c1" && b === "a1",
      panicTriggered: (_m, s, r) => s === "b1" && r === "a1",
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { sentGrp.push({ to, body, kind: meta.kind }); },
    }, { digestDebounceMs: 1_000 });
    coordGrp.registerMeetup({ meetupId: "m-grp-dir", app: "friendship", city: "nyc", startMs: START, participants: ["a1", "b1", "c1", "d1"], primaryVenueId: cafe.id });
    coordGrp.handleInbound("a1", "I'm here!", START - 5 * MINUTE, "m-grp-dir");
    coordGrp.tick(START - 4 * MINUTE);
    expect(sentGrp.filter(s => s.kind === "arrival_relay").map(s => s.to)).toEqual(["d1"]);
  });

  test("opted-out sender cannot quarantine venues, pivot a meetup, or close it as met", () => {
    const vm = new VenueManager();
    const { primary, backup } = nycAllAgesVenues();

    const sent: Array<{ to: string; body: string; kind: string }> = [];
    const parties: Record<string, MeetupPartyInfo> = {
      a1: { id: "a1", firstName: "Ada", age: 29, optedOut: true, confirmed: true },
      b1: { id: "b1", firstName: "Ben", age: 30, optedOut: false, confirmed: true },
    };
    const host: MeetupCoordHost = {
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => parties[id],
      blocked: () => false,
      panicTriggered: () => false,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { sent.push({ to, body, kind: meta.kind }); },
    };
    const coord = new MeetupCoordinator(host);
    coord.registerMeetup({
      meetupId: "m-optout",
      app: "friendship",
      city: "nyc",
      startMs: START,
      participants: ["a1", "b1"],
      primaryVenueId: primary.id,
      backupVenueId: backup.id,
    });

    const pivotRes = coord.handleInbound("a1", "It's closed today!", START - 10 * MINUTE, "m-optout");
    expect(pivotRes.handled).toBe(false);
    expect(pivotRes.pivotedToVenueId).toBeUndefined();
    expect(coord.getMeetup("m-optout")?.activeVenueId).toBe(primary.id);
    expect(coord.getMeetup("m-optout")?.pivoted).toBe(false);
    expect(vm.getVenue(primary.id)?.status).toBe("active");
    expect(sent).toEqual([]);

    const metRes = coord.handleInbound("a1", "We found each other!", START + 5 * MINUTE, "m-optout");
    expect(metRes.handled).toBe(false);
    expect(coord.getMeetup("m-optout")?.met).toBe(false);
    expect(coord.getMeetup("m-optout")?.closed).toBe(false);
  });

  test("venue_full never self-pivots back onto the same active venue", () => {
    const vm = new VenueManager();
    const { primary } = nycAllAgesVenues();

    const sent: Array<{ to: string; body: string; kind: string }> = [];
    const coord = new MeetupCoordinator({
      venues: vm,
      ratesPhotos: false,
      party: (_m, id) => ({ id, firstName: id === "a1" ? "Ada" : "Ben", age: 29, optedOut: false, confirmed: true }),
      blocked: () => false,
      panicTriggered: () => false,
      fallbackBackupVenue: () => primary,
      privateFacts: () => ({ forbidden: [], canaries: [] }),
      send: (to, body, meta) => { sent.push({ to, body, kind: meta.kind }); },
    });
    coord.registerMeetup({
      meetupId: "m-self-pivot",
      app: "friendship",
      city: "nyc",
      startMs: START,
      participants: ["a1", "b1"],
      primaryVenueId: primary.id,
      backupVenueId: primary.id,
    });

    const res = coord.handleInbound("a1", "The place is completely full!", START - 10 * MINUTE, "m-self-pivot");
    expect(res.pivotedToVenueId).toBeUndefined();
    expect(res.notifiedNoBackup).toBe(true);
    expect(coord.getMeetup("m-self-pivot")?.pivoted).toBe(false);
    expect(sent.every(s => s.body.includes("don't have a verified backup"))).toBe(true);
  });
});
