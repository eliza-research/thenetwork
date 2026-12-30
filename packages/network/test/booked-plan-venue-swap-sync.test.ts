import { expect, test } from "vitest";
import { ALL_SEED_VENUES, DAY, HOUR, MINUTE } from "@thenetwork/core";
import { friendshipPack, type plans } from "@thenetwork/engine";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { planCatalogPlace } from "../src/network.ts";
import { PLAN_VENUES } from "../src/plans.ts";
import { Mini, START } from "./mini.ts";

const member = (id: string) => ({
  id,
  name: `${id.toUpperCase()}lison Park`,
  age: 30,
  area: "Greenpoint",
  interests: ["climbing", "hiking"],
  skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
});

const submit = (w: Mini, plan: plans.Plan, now: number) =>
  (w.net as unknown as { submitPlan(plan: plans.Plan, at: number): { id: string } | undefined }).submitPlan(plan, now)!.id;

async function setupBookedPlanWithPendingMember() {
  const ids = ["a", "b", "c", "d"];
  const w = new Mini(ids.map(member), { inlineJudge: holdEveryItem.inline, plans: false });
  await w.onboard(...ids);
  const now = w.clock.now();
  const initialPlace = { name: "Brooklyn Boulders", area: "Gowanus" };
  const plan: plans.Plan = {
    id: "plan_venue_swap_sync",
    city: "nyc",
    activityId: "bouldering",
    place: initialPlace,
    window: { start: now + 6 * DAY, end: now + 6 * DAY + 2 * HOUR },
    invited: ids,
    alternates: [],
    partner: false,
    size: { min: 3, target: 4, max: 4 },
    quorum: 3,
    probeDeadline: now + 4 * DAY,
    score: 0.7,
    u: {},
    familiar: {},
    createdAt: now,
    category: "hobby",
  };
  const submitted = submit(w, plan, now);
  await w.net.tick(now);
  const item = w.net.reviewQueue().find(i => i.oppId === submitted)!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 2 * DAY)).toBe(true);

  await w.say("a", "yes");
  await w.say("b", "yes");
  await w.say("c", "yes");
  const opp = w.net.opps.get(item.oppId)!;
  expect(opp.stage).toBe("scheduled");
  return { w, opp, oppId: item.oppId, initialPlace };
}

test("late joiner on a booked plan receives the swapped venue and area instead of the rejected original venue", async () => {
  const { w, opp, initialPlace } = await setupBookedPlanWithPendingMember();

  await w.say("a", "Too loud there, can we do somewhere quieter instead?");
  expect(w.log("venue_swapped")).toHaveLength(1);
  const swappedVenue = opp.venue!;
  const swappedVenueId = opp.venueId!;
  const swappedArea = opp.venueArea!;
  expect(swappedVenue).not.toBe(initialPlace.name);
  expect(swappedArea.length).toBeGreaterThan(0);

  expect(opp.plan?.venueId).toBe(swappedVenueId);
  expect(opp.plan?.place.name).toBe(swappedVenue);
  expect(opp.plan?.place.area).toBe(swappedArea);
  expect(opp.planRun?.plan.venueId).toBe(swappedVenueId);
  expect(opp.planRun?.plan.place.name).toBe(swappedVenue);
  expect(opp.planRun?.plan.place.area).toBe(swappedArea);

  const markD = w.mark();
  await w.say("d", "yes");
  const revealsToD = w.to("d", markD);
  expect(revealsToD.some(m => m.body.includes(swappedVenue))).toBe(true);
  expect(revealsToD.some(m => m.body.includes(initialPlace.name))).toBe(false);
});

test("arrival backup pivot on a booked plan updates o.plan venue and area fields to match the backup venue", async () => {
  const { w, opp } = await setupBookedPlanWithPendingMember();
  expect(opp.backupVenueId).toBeDefined();
  const backupId = opp.backupVenueId!;

  w.clock.set(opp.meetingAt! - 10 * MINUTE);
  await w.say("a", "The place is closed right now!");

  expect(opp.backupPivoted).toBe(true);
  expect(opp.venueId).toBe(backupId);
  expect(opp.plan?.venueId).toBe(backupId);
  expect(opp.plan?.place.name).toBe(opp.venue);
  expect(opp.plan?.place.area).toBe(opp.venueArea);
  expect(opp.planRun?.plan.venueId).toBe(backupId);
  expect(opp.planRun?.plan.place.name).toBe(opp.venue);
  expect(opp.planRun?.plan.place.area).toBe(opp.venueArea);
});

test("checkBackupPivot on a booked plan syncs o.plan venue and area fields", async () => {
  const { w, opp, oppId } = await setupBookedPlanWithPendingMember();
  expect(opp.backupVenueId).toBeDefined();
  const backupId = opp.backupVenueId!;

  w.clock.set(opp.meetingAt! - 10 * MINUTE);
  const res = w.net.checkBackupPivot(oppId, { closed: true }, { apply: true });
  expect(res.shouldPivot).toBe(true);
  expect(opp.backupPivoted).toBe(true);
  expect(opp.venueId).toBe(backupId);
  expect(opp.plan?.venueId).toBe(backupId);
  expect(opp.plan?.place.name).toBe(opp.venue);
  expect(opp.plan?.place.area).toBe(opp.venueArea);
  expect(opp.planRun?.plan.venueId).toBe(backupId);
  expect(opp.planRun?.plan.place.name).toBe(opp.venue);
  expect(opp.planRun?.plan.place.area).toBe(opp.venueArea);
});

test("teen table venue swap stays in the all-ages plan catalog, notifies peers, and gives a late joiner the swapped venue", async () => {
  const teenPlace = (() => {
    for (const venue of PLAN_VENUES) {
      if (!venue.allAges || !venue.adultPlans) continue;
      for (const activityId of venue.activities) {
        if (!planCatalogPlace({ venueId: venue.id, activityId, city: "nyc" })) continue;
        const peers = PLAN_VENUES.filter(v => v.id !== venue.id && planCatalogPlace({ venueId: v.id, activityId, city: "nyc" }));
        if (peers.length >= 1) return { venue, activityId };
      }
    }
    throw new Error("no multi-venue all-ages plan activity");
  })();

  const cast: ReadonlyArray<{ id: string; name: string; age: number; born: number }> = [
    { id: "t16", name: "Tess Ruiz", age: 16, born: 20100315 },
    { id: "t17", name: "Uma Park", age: 17, born: 20090601 },
    { id: "t18", name: "Wes Hale", age: 18, born: 20080601 },
    { id: "z17", name: "Zoe Kim", age: 17, born: 20090901 },
  ];
  const ids = cast.map(c => c.id);
  const w = new Mini(
    cast.map(c => ({ id: c.id, name: c.name, age: c.age, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] })),
    { app: "friendship", city: "nyc", inlineJudge: holdEveryItem.inline, plans: false, pack: friendshipPack },
  );
  for (const c of cast) {
    Object.assign(w.members.find(m => m.id === c.id)!, { birthKey: c.born, birthExact: true, ageCheckPassed: true, ageConflict: false, teenBarred: false });
  }
  await w.onboard(...ids);

  const now = w.clock.now();
  const saturday11 = Date.UTC(2026, 9, 10, 15);
  const plan: plans.Plan = {
    id: "teen_table_swap_sync",
    city: "nyc",
    activityId: teenPlace.activityId,
    venueId: teenPlace.venue.id,
    place: { name: teenPlace.venue.name, area: teenPlace.venue.area },
    window: { start: saturday11, end: saturday11 + 2 * HOUR },
    invited: ids,
    alternates: [],
    partner: false,
    size: { min: 3, target: 4, max: 4 },
    quorum: 3,
    probeDeadline: START + 4 * DAY,
    score: 0.6,
    u: {},
    familiar: {},
    createdAt: START,
    category: "social",
  };
  const submitted = submit(w, plan, now);
  await w.net.tick(now);
  expect(w.net.review(submitted, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 3 * DAY)).toBe(true);

  for (const id of ["t16", "t17", "t18"]) await w.say(id, "yes");
  const opp = w.net.opps.get(submitted)!;
  expect(opp.stage).toBe("scheduled");
  expect(w.net.teenItemCurrent(submitted)).toBe(true);

  const swapMark = w.mark();
  await w.say("t16", "Too loud there, can we do somewhere quieter instead?");
  expect(w.log("venue_swapped")).toHaveLength(1);
  expect(opp.venueId).not.toBe(teenPlace.venue.id);
  expect(opp.plan?.venueId).toBe(opp.venueId);
  expect(opp.plan?.place.name).toBe(opp.venue);
  expect(opp.plan?.place.area).toBe(opp.venueArea);
  expect(planCatalogPlace(opp.plan!)).toBe(true);
  expect(w.net.teenItemCurrent(submitted)).toBe(true);
  expect(w.to("t17", swapMark).some(m => m.body.includes(opp.venue!))).toBe(true);
  expect(w.to("t18", swapMark).some(m => m.body.includes(opp.venue!))).toBe(true);

  const joinMark = w.mark();
  await w.say("z17", "yes");
  expect(opp.stage).toBe("scheduled");
  expect(w.net.teenItemCurrent(submitted)).toBe(true);
  expect(w.to("z17", joinMark).some(m => m.body.includes(opp.venue!))).toBe(true);
  expect(w.to("z17", joinMark).some(m => m.body.includes(teenPlace.venue.name))).toBe(false);
  expect(w.net.venues.getVenue(opp.venueId!)).toBeUndefined();
});

test("teen table venue swap does not pass a wheelchair red line on catalog places without verified accessibility facts", async () => {
  const teenPlace = (() => {
    for (const venue of PLAN_VENUES) {
      if (!venue.allAges || !venue.adultPlans) continue;
      for (const activityId of venue.activities) {
        if (!planCatalogPlace({ venueId: venue.id, activityId, city: "nyc" })) continue;
        const peers = PLAN_VENUES.filter(v => v.id !== venue.id && planCatalogPlace({ venueId: v.id, activityId, city: "nyc" }));
        if (peers.length >= 1) return { venue, activityId };
      }
    }
    throw new Error("no multi-venue all-ages plan activity");
  })();

  const cast: ReadonlyArray<{ id: string; name: string; age: number; born: number }> = [
    { id: "t16", name: "Tess Ruiz", age: 16, born: 20100315 },
    { id: "t17", name: "Uma Park", age: 17, born: 20090601 },
    { id: "t18", name: "Wes Hale", age: 18, born: 20080601 },
  ];
  const ids = cast.map(c => c.id);
  const w = new Mini(
    cast.map(c => ({ id: c.id, name: c.name, age: c.age, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] })),
    { app: "friendship", city: "nyc", inlineJudge: holdEveryItem.inline, plans: false, pack: friendshipPack },
  );
  for (const c of cast) {
    Object.assign(w.members.find(m => m.id === c.id)!, { birthKey: c.born, birthExact: true, ageCheckPassed: true, ageConflict: false, teenBarred: false });
  }
  await w.onboard(...ids);

  const now = w.clock.now();
  const saturday11 = Date.UTC(2026, 9, 10, 15);
  const plan: plans.Plan = {
    id: "teen_table_wheelchair_red_line",
    city: "nyc",
    activityId: teenPlace.activityId,
    venueId: teenPlace.venue.id,
    place: { name: teenPlace.venue.name, area: teenPlace.venue.area },
    window: { start: saturday11, end: saturday11 + 2 * HOUR },
    invited: ids,
    alternates: [],
    partner: false,
    size: { min: 3, target: 3, max: 3 },
    quorum: 3,
    probeDeadline: START + 4 * DAY,
    score: 0.6,
    u: {},
    familiar: {},
    createdAt: START,
    category: "social",
  };
  const submitted = submit(w, plan, now);
  await w.net.tick(now);
  expect(w.net.review(submitted, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 3 * DAY)).toBe(true);

  for (const id of ids) await w.say(id, "yes");
  const opp = w.net.opps.get(submitted)!;
  expect(opp.stage).toBe("scheduled");

  await w.say("t16", "I need a wheelchair accessible place instead");
  expect(w.log("venue_swapped")).toHaveLength(0);
  expect(w.log("venue_pivot_exhausted")).toHaveLength(1);
  expect(opp.venueId).toBe(teenPlace.venue.id);
});

test("checkBackupPivot pivots a group larger than six to an open-event backup venue", async () => {
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  const w = new Mini(ids.map(member), { inlineJudge: holdEveryItem.inline, plans: false });
  await w.onboard(...ids);
  const now = w.clock.now();
  const plan: plans.Plan = {
    id: "plan_backup_open_event",
    city: "nyc",
    activityId: "bouldering",
    place: { name: "Brooklyn Boulders", area: "Gowanus" },
    window: { start: now + 6 * DAY, end: now + 6 * DAY + 2 * HOUR },
    invited: ids,
    alternates: [],
    partner: false,
    size: { min: 3, target: 8, max: 8 },
    quorum: 3,
    probeDeadline: now + 4 * DAY,
    score: 0.7,
    u: {},
    familiar: {},
    createdAt: now,
    category: "hobby",
  };
  const submitted = submit(w, plan, now);
  await w.net.tick(now);
  const item = w.net.reviewQueue().find(i => i.oppId === submitted)!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 2 * DAY)).toBe(true);
  for (const id of ids) await w.say(id, "yes");
  const opp = w.net.opps.get(item.oppId)!;
  expect(opp.stage).toBe("scheduled");
  expect(opp.participants.filter(id => opp.status.get(id) === "yes")).toHaveLength(8);

  const seed = ALL_SEED_VENUES.find(v => v.city === "nyc" && v.openEventEligible && v.walkInGroupCapacity >= 8)!;
  const backup = {
    ...seed,
    hours: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, openMin: 0, closeMin: 24 * 60 })),
    safetyScore: 10,
    transitScore: 5,
  };
  opp.backupVenueId = backup.id;
  w.clock.set(opp.meetingAt! - 10 * MINUTE);
  const notOpenEvent = { ...backup, openEventEligible: false };
  expect(w.net.checkBackupPivot(item.oppId, { closed: true }, { venuePool: [notOpenEvent], apply: false }).shouldPivot).toBe(false);
  const res = w.net.checkBackupPivot(item.oppId, { closed: true }, { venuePool: [backup], apply: true });
  expect(res.shouldPivot).toBe(true);
  expect(opp.venueId).toBe(backup.id);
});
