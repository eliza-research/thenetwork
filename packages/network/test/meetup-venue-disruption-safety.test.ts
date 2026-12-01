import { expect, test } from "vitest";
import { ALL_SEED_VENUES, MINUTE, type MemberId, type VenueRecord } from "@thenetwork/core";
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

const BASE_VENUE = ALL_SEED_VENUES.find(v => v.city === "nyc" && v.public && v.status === "active")!;

const BAR_21_BACKUP: VenueRecord = {
  ...BASE_VENUE,
  id: "nyc-adult-bar-21",
  name: "Velvet Cocktails",
  city: "nyc",
  neighborhood: "Greenpoint",
  address: "210 Franklin St, Brooklyn, NY",
  arrivalLandmark: "by the neon bar sign",
  ageMin: 21,
  isBarOnly: true,
  alcoholCentric: true,
  public: true,
  status: "active",
};

const HYDRATED_BACKUP: VenueRecord = {
  ...BASE_VENUE,
  id: "nyc-runtime-hydrated-cafe",
  name: "Hydrated Backup Cafe",
  city: "nyc",
  neighborhood: "SoHo",
  address: "88 Crosby St, New York, NY",
  arrivalLandmark: "by the blue awning",
  ageMin: 0,
  isBarOnly: false,
  alcoholCentric: false,
  public: true,
  status: "active",
};

test("teen-only friend meetup never pivots to a 21+ bar-only backup on venue disruption", async () => {
  const w = new Mini([
    { id: "t16", name: "Tess Ruiz", age: 16, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" }] },
    { id: "t17", name: "Uma Park", age: 17, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" }] },
  ], { app: "friends", city: "nyc", inlineJudge: simulatedReviewJudge({ exceptions: false }), arrivalBriefs: false });

  Object.assign(w.members.find(m => m.id === "t16")!, { birthKey: 20100315, birthExact: true, ageConflict: false, teenBarred: false });
  Object.assign(w.members.find(m => m.id === "t17")!, { birthKey: 20090601, birthExact: true, ageConflict: false, teenBarred: false });
  w.verify("t16", "t17");
  for (const a of ["hi!", "I'm 16.", "More time outdoors.", "Weekends, mostly.", "One-on-one is good."]) await w.say("t16", a);
  for (const a of ["hi!", "I'm 17.", "More time outdoors.", "Weekends, mostly.", "One-on-one is good."]) await w.say("t17", a);
  await w.say("t16", "Can you find me a regular climbing partner?");
  await w.net.tick(w.clock.now());
  await w.answerProbes(["t16", "t17"]);
  const opp = [...w.net.opps.values()].find(o => o.stage === "scheduled" && o.participants.includes("t16"))!;
  const oppId = opp.id;
  expect(opp.stage).toBe("scheduled");
  expect(opp.teenRuleAt).toBeDefined();

  const originalVenueId = opp.venueId;
  w.net.setVenueRuntimeContext({ venues: [BAR_21_BACKUP] });
  opp.backupVenueId = BAR_21_BACKUP.id;
  w.net.meetups.getMeetup(oppId)!.backupVenueId = BAR_21_BACKUP.id;

  w.clock.set(opp.meetingAt! - 10 * MINUTE);
  const pivotRes = w.net.checkBackupPivot(oppId, { closed: true }, { venuePool: [BAR_21_BACKUP], apply: true });
  expect(pivotRes.shouldPivot).toBe(false);
  expect(opp.backupPivoted).toBeFalsy();
  expect(opp.venueId).toBe(originalVenueId);
});

test("runtime-hydrated backup venue sends a single pivot notice without a contradictory no-backup notice", async () => {
  const w = new Mini([
    { id: "a", name: "Ada Stone", age: 30, area: "SoHo", interests: ["coffee", "books"] },
    { id: "b", name: "Bea Lowe", age: 31, area: "SoHo", interests: ["coffee", "books"] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  w.verify("a", "b");
  await w.onboard("a", "b");
  const oppId = w.propose(["a", "b"], { category: "social", objective: "Coffee catchup" });
  await w.answerProbes(["a", "b"]);
  const opp = w.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");

  w.net.setVenueRuntimeContext({ venues: [HYDRATED_BACKUP] });
  opp.backupVenueId = HYDRATED_BACKUP.id;
  w.net.meetups.getMeetup(oppId)!.backupVenueId = HYDRATED_BACKUP.id;

  w.clock.set(opp.meetingAt! - 10 * MINUTE);
  const mark = w.mark();
  await w.say("a", "The cafe is closed right now!");

  const toB = w.to("b", mark).map(m => m.body);
  expect(opp.venueId).toBe(HYDRATED_BACKUP.id);
  expect(toB.some(body => body.includes("don't have a verified backup"))).toBe(false);
  expect(toB.filter(body => body.includes(HYDRATED_BACKUP.name))).toHaveLength(1);
});

test("panic-halted meetup blocks backup pivot and no-backup disruption broadcasts", async () => {
  const w = new Mini([
    { id: "a", name: "Ada Stone", age: 30, area: "SoHo", interests: ["coffee", "books"] },
    { id: "b", name: "Bea Lowe", age: 31, area: "SoHo", interests: ["coffee", "books"] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  w.verify("a", "b");
  await w.onboard("a", "b");
  const oppId = w.propose(["a", "b"], { category: "social", objective: "Coffee catchup" });
  await w.answerProbes(["a", "b"]);
  const opp = w.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");

  w.net.setVenueRuntimeContext({ venues: [HYDRATED_BACKUP] });
  opp.backupVenueId = HYDRATED_BACKUP.id;
  const meetup = w.net.meetups.getMeetup(oppId)!;
  meetup.backupVenueId = HYDRATED_BACKUP.id;

  w.net.relayPanicExit("b" as MemberId, oppId);
  w.clock.set(opp.meetingAt! - 10 * MINUTE);
  const pivotCheck = w.net.checkBackupPivot(oppId, { closed: true }, { venuePool: [HYDRATED_BACKUP], apply: true });
  expect(pivotCheck.shouldPivot).toBe(false);

  meetup.backupVenueId = undefined;
  const mark = w.mark();
  w.net.meetups.handleInbound("a", "The cafe is closed right now!", w.clock.now());
  expect(w.to("b", mark)).toEqual([]);
});
