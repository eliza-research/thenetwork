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
  "let's meet somewhere else ty",
  "let's meet somewhere else, ty",
  "LET'S MEET SOMEWHERE ELSE, TY!",
  "let's meet somewhere else many thanks",
  "let's meet somewhere else, many thanks",
  "can we meet somewhere else many thanks?",
  "let's go somewhere else many thank you",
  "let's meet somewhere else many thanks so much",
  "let's meet somewhere else thx",
  "let's meet somewhere else, thank you!",
])("a polite tailed venue swap request %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);
  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a many-thanks tailed venue swap request in the booked reply swaps the booked venue", async () => {
  const { sim, oppId } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  await sim.say("v1", "let's meet somewhere else, many thanks");
  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test.each([
  "let's meet somewhere else ty tomorrow",
  "let's meet somewhere else many thanks if it rains",
  "let's meet somewhere else, just kidding ty",
  "let's not meet somewhere else ty",
  "should we go somewhere else many thanks?",
  "she said let's meet somewhere else ty",
  "that place works for me, many thanks",
  "many thanks",
  "ty",
])("a polite-tailed non-swap %s does not swap the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);
  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.log("venue_pivoted")).toEqual([]);
});
