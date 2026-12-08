// spec/product/stories.md, "Story F53 — Match across five launch cities, suggest one
// red-line-safe venue, and pivot cleanly": a matched member "lets me swap cleanly
// without endless back-and-forth", with at most three venue pivots per scheduling round.
import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { venueSwapIntent } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("unit: thanks-headed somewhere-else requests are venue swaps", () => {
  for (const text of [
    "thanks, let's meet somewhere else",
    "thank you, let's meet somewhere else",
    "thanks so much, let's meet somewhere else",
    "thanks, can we meet somewhere else?",
    "thx, let's meet somewhere else",
    "ty, let's meet somewhere else",
    "please, let's meet somewhere else",
    "Thanks! Let's meet somewhere else",
    "thanks, let's go somewhere else",
    "thanks, meet somewhere else",
    "thanks, go somewhere else",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: bare somewhere-else requests still swap", () => {
  for (const text of [
    "let's meet somewhere else",
    "can we meet somewhere else?",
    "let's go somewhere else",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: thanks-headed venue-change keywords still swap", () => {
  for (const text of [
    "thanks, somewhere quieter",
    "thanks, swap the venue",
    "thanks, change the place",
    "thanks, a different place please",
    "thanks, swap the venue — never mind the cost, I'll cover it",
    "swap the venue — never mind the cost, I'll cover it",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: thanks-headed non-swaps stay non-swaps", () => {
  for (const text of [
    "thanks, let's meet somewhere else if it rains",
    "thanks, let's meet somewhere else tomorrow",
    "thanks, let's meet somewhere else at 8",
    "thanks, let's meet somewhere else and later?",
    "thanks, let's meet somewhere else, just kidding",
    "thanks, let's not meet somewhere else",
    "thanks, should we go somewhere else?",
    "thanks, do you want to go somewhere else?",
    "thanks, I don't want to go somewhere else",
    "thanks, that place works for me",
    "thanks, somewhere else would be fine too, that place works",
    "thanks, don't change the venue",
    "thanks, please don't change the spot",
    "thanks, no need to swap the spot, see you there",
    "thanks, let's meet somewhere else. never mind",
    "thanks, swap the venue. scratch that",
    "thanks, let's meet somewhere else. forget it",
  ]) expect(venueSwapIntent(text)).toBe(false);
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
  "thanks, let's meet somewhere else",
  "thank you, let's meet somewhere else",
  "thanks, can we meet somewhere else?",
])("a thanks-headed somewhere-else request %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);
  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a thanks-headed conditional somewhere-else request does not swap the booked venue", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "thanks, let's meet somewhere else if it rains");
  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.log("venue_pivoted")).toEqual([]);
});

test("a correction in the same booked reply keeps the original venue", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;
  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "Thanks, let's meet somewhere else. Actually, the original venue works for me.");
  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
});

test("capitalization, curly apostrophes and whitespace keep direct requests working", () => {
  expect(venueSwapIntent(" THANK YOU — LET'S MEET SOMEWHERE ELSE! ")).toBe(true);
  expect(venueSwapIntent("   ")).toBe(false);
});
