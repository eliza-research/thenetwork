// spec/product/stories.md, "Story F53 — Match across five launch cities, suggest one
// red-line-safe venue, and pivot cleanly": a matched member "lets me swap cleanly
// without endless back-and-forth", with at most three venue pivots per scheduling round.
import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { venueSwapIntent } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("unit: signed somewhere-else requests are venue swaps", () => {
  for (const text of [
    "let's meet somewhere else - Sam",
    "let's meet somewhere else — Sam",
    "let's meet somewhere else – Alice Smith",
    "can we meet somewhere else - Sam",
    "let's go somewhere else - Sam",
    "meet somewhere else - Sam",
    "go somewhere else - Sam",
    "let's meet somewhere else please - Sam",
    "let's meet somewhere else - Sam.",
    "  let's meet somewhere else - Sam  ",
  ]) expect(venueSwapIntent(text), text).toBe(true);
});

test("unit: bare somewhere-else requests still swap", () => {
  for (const text of [
    "let's meet somewhere else",
    "can we meet somewhere else?",
    "let's go somewhere else",
  ]) expect(venueSwapIntent(text), text).toBe(true);
});

test("unit: signed non-swaps stay non-swaps", () => {
  for (const text of [
    "let's meet somewhere else - sam",
    "let's meet somewhere else - tomorrow",
    "let's meet somewhere else - Sam?",
    "let's meet somewhere else - Sam if it rains",
    "let's meet somewhere else — If Necessary",
    "let's meet somewhere else — Unless Necessary",
    "let's meet somewhere else if it rains - Sam",
    "let's meet somewhere else tomorrow - Sam",
    "let's meet somewhere else at 8 - Sam",
    "let's meet somewhere else, just kidding - Sam",
    "let's meet somewhere else — Just Kidding",
    "let's meet somewhere else — Never Mind",
    "let's meet somewhere else — Later",
    "let's meet somewhere else — Tomorrow",
    "let's meet somewhere else - Jk",
    "let's not meet somewhere else - Sam",
    "should we go somewhere else? - Sam",
    "I don't want to go somewhere else - Sam",
    "that place works for me - Sam",
    "she said let's meet somewhere else - Sam",
    "let's meet somewhere else -",
  ]) expect(venueSwapIntent(text), text).toBe(false);
});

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
  "let's meet somewhere else - Sam",
  "let's meet somewhere else — Sam",
])("a signed somewhere-else request %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);
  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a signed somewhere-else request in the booked reply swaps the booked venue", async () => {
  const { sim, oppId } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  await sim.say("v1", "let's meet somewhere else - Sam");
  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a retracted somewhere-else request in the booked reply keeps the booked venue", async () => {
  const { sim, oppId } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  await sim.say("v1", "let's meet somewhere else — Just Kidding");
  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});
