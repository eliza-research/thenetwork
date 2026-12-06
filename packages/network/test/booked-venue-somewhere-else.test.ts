import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import type { plans } from "@thenetwork/engine";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { Mini } from "./mini.ts";

async function bookPair() {
  const sim = new Mini([
    { id: "v1", name: "Valerie Cho", age: 31, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "v2", name: "Victor Reyes", age: 32, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("v1", "v2");
  await sim.onboard("v1", "v2");
  const oppId = sim.propose(["v1", "v2"]);
  await sim.answerProbes(["v1", "v2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  return { sim, oppId, meetingAt: opp.meetingAt! };
}

test.each([
  "let's meet somewhere else",
  "let’s meet somewhere else",
  "can we meet somewhere else?",
])("a somewhere-else venue request %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test.each([
  "can we meet in Williamsburg instead?",
  "can we do Williamsburg instead?",
  "let's meet in Williamsburg instead",
  "could we meet in Williamsburg instead?",
])("a neighborhood-named venue change %s swaps the booked venue and tells the peer", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  const mark = sim.mark();
  await sim.say("v1", text);

  const after = sim.net.opps.get(oppId)!;
  expect(after.venueId).not.toBe(originalVenueId);
  expect(after.stage).toBe("scheduled");
  expect(sim.to("v2", mark).map(s => s.body).join(" ")).toContain(after.venue);
});

test("a neighborhood-named request for the booked venue neighborhood does not swap the booked venue", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "can we meet in Flatiron instead?");

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
  expect(sim.log("venue_pivoted")).toEqual([]);
});

test.each([
  "I don't want to meet in Williamsburg",
  "should we meet in Williamsburg instead?",
  "I live in Williamsburg",
  "let's meet in Williamsburg tomorrow instead",
  "Can we meet in Williamsburg instead next Friday?",
  "Let's meet in Williamsburg instead on Saturday",
  "can we meet in Williamsburg instead on December 12?",
  "she said let's meet in Williamsburg instead",
  "If I get off work early, can we meet in Williamsburg instead?",
  "unless work runs late, can we meet in Williamsburg instead?",
])("a non-request neighborhood text %s does not swap the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.log("venue_pivoted")).toEqual([]);
});

test("a somewhere-else venue request in the booked reply swaps the booked venue", async () => {
  const { sim, oppId } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  await sim.say("v1", "let's meet somewhere else");

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test.each([
  "let's meet somewhere else, just kidding",
  "let's meet somewhere else if it rains",
  "let's meet somewhere else tomorrow",
  "let's meet somewhere else another day",
  "let's meet somewhere else at 8",
  "let's meet somewhere else and later?",
  "let's not meet somewhere else",
  "I don't want to go somewhere else",
  "should we go somewhere else?",
  "do you want to go somewhere else?",
])("a somewhere-else text %s does not swap the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.log("venue_pivoted")).toEqual([]);
});

test.each([
  "that place works for me",
  "somewhere else would be fine too, that place works",
])("a contented venue reply %s does not swap the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.log("venue_pivoted")).toEqual([]);
});

test.each([
  "please don't change the spot",
  "Don’t change venue",
  "let's not change the venue",
  "never change the place lol",
  "no need to swap the spot, see you there",
  "no  need to change the venue",
  "no need  to swap the spot",
  "please don't  change the spot",
  "don't change the spot, change the time",
  "I said not to change the venue",
  "I told you not to change the venue",
  "not to swap the venue please",
  "I don't want to change the venue",
  "I do not want to change the venue",
  "never want to change the venue",
  "don't need to change the venue",
  "don't ever change the venue",
  "do not ever swap the spot",
  "I don't want you to change the venue",
  "I don't think it's too far",
  "don't think it is too far",
  "I don't find it too loud",
  "I don't think the place is too far",
])("a negated venue change %s does not swap the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
  expect(sim.log("venue_pivoted")).toEqual([]);
});

test.each([
  "why not change the venue?",
  "why  not change the venue?",
  "Why   not swap the spot?",
  "why \tnot change the place",
  "why not to change the venue?",
  "if not change the venue",
  "If  not, swap the spot",
  "don't mind, change the place",
  "not a fan, change the spot please",
  "don't think it's too far but change the venue",
])("a venue change after a negation elsewhere %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a somewhere-else request with no reason does not move a group plan venue", async () => {
  const ids = ["g1", "g2", "g3", "g4"];
  const member = (id: string) => ({
    id,
    name: `${id.toUpperCase()}lison Park`,
    age: 30,
    area: "Greenpoint",
    interests: ["climbing", "hiking"],
    skills: ["belaying"],
    wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }],
  });
  const w = new Mini(ids.map(member), { inlineJudge: holdEveryItem.inline, plans: false });
  await w.onboard(...ids);
  const now = w.clock.now();
  const plan: plans.Plan = {
    id: "plan_somewhere_else",
    city: "nyc",
    activityId: "bouldering",
    place: { name: "Brooklyn Boulders", area: "Gowanus" },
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
  const submitted = (w.net as unknown as { submitPlan(plan: plans.Plan, at: number): { id: string } | undefined }).submitPlan(plan, now)!.id;
  await w.net.tick(now);
  const item = w.net.reviewQueue().find(i => i.oppId === submitted)!;
  expect(w.net.review(item.oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await w.runUntil(() => ids.every(id => w.probed(id)), 2 * DAY)).toBe(true);

  await w.say("g1", "yes");
  await w.say("g2", "yes");
  await w.say("g3", "yes");
  const opp = w.net.opps.get(item.oppId)!;
  expect(opp.stage).toBe("scheduled");
  const venueId = opp.venueId;

  await w.say("g1", "let's meet somewhere else");

  expect(opp.venueId).toBe(venueId);
  expect(w.log("venue_swapped")).toEqual([]);
});
