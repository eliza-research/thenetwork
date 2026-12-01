import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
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
  "that place is not too far",
  "that place isn't too pricey",
  "that spot is not too loud",
  "I haven't been there",
])("negated venue complaint %s does not swap the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.log("venue_pivoted")).toEqual([]);
});

test.each([
  "that place is too far, somewhere closer",
  "not too far, somewhere closer",
  "no, too far",
])("a real venue objection %s still swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
});
