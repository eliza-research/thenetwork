import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import { type plans } from "@thenetwork/engine";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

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

test("late joiner on a booked plan receives the swapped venue instead of the rejected original venue", async () => {
  const { w, opp, initialPlace } = await setupBookedPlanWithPendingMember();

  await w.say("a", "Too loud there, can we do somewhere quieter instead?");
  expect(w.log("venue_swapped")).toHaveLength(1);
  const swappedVenue = opp.venue!;
  const swappedVenueId = opp.venueId!;
  expect(swappedVenue).not.toBe(initialPlace.name);

  expect(opp.plan?.venueId).toBe(swappedVenueId);
  expect(opp.plan?.place.name).toBe(swappedVenue);
  expect(opp.planRun?.plan.venueId).toBe(swappedVenueId);
  expect(opp.planRun?.plan.place.name).toBe(swappedVenue);

  const markD = w.mark();
  await w.say("d", "yes");
  const revealsToD = w.to("d", markD);
  expect(revealsToD.some(m => m.body.includes(swappedVenue))).toBe(true);
  expect(revealsToD.some(m => m.body.includes(initialPlace.name))).toBe(false);
});

test("arrival backup pivot on a booked plan updates o.plan venue fields to match the backup venue", async () => {
  const { w, opp } = await setupBookedPlanWithPendingMember();
  expect(opp.backupVenueId).toBeDefined();
  const backupId = opp.backupVenueId!;

  w.clock.set(opp.meetingAt! - 10 * MINUTE);
  await w.say("a", "The place is closed right now!");

  expect(opp.backupPivoted).toBe(true);
  expect(opp.venueId).toBe(backupId);
  expect(opp.plan?.venueId).toBe(backupId);
  expect(opp.plan?.place.name).toBe(opp.venue);
  expect(opp.planRun?.plan.venueId).toBe(backupId);
  expect(opp.planRun?.plan.place.name).toBe(opp.venue);
});
