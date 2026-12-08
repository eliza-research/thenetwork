// spec/product/stories.md, "Story F53 — Match across five launch cities, suggest one
// red-line-safe venue, and pivot cleanly": a matched member "lets me swap cleanly
// without endless back-and-forth", with at most three venue pivots per scheduling round.
import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { venueSwapIntent } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("unit: oops-headed somewhere-else requests are venue swaps", () => {
  for (const text of [
    "oops, let's meet somewhere else",
    "oops! let's meet somewhere else",
    "oops. let's meet somewhere else",
    "oops let's meet somewhere else",
    "Oops, let's meet somewhere else",
    "oops, can we meet somewhere else?",
    "oops, let's go somewhere else",
    "oops, meet somewhere else",
    "oops, go somewhere else",
    "Oops — let's meet somewhere else",
    "oops, let's meet somewhere else please",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: bare somewhere-else requests still swap", () => {
  for (const text of [
    "let's meet somewhere else",
    "can we meet somewhere else?",
    "let's go somewhere else",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: oops-headed venue-change keywords still swap", () => {
  for (const text of [
    "oops, somewhere quieter",
    "oops, swap the venue",
    "oops, change the place",
    "oops, a different place please",
    "oops, swap the venue — never mind the cost, I'll cover it",
    "swap the venue — never mind the cost, I'll cover it",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: a time-only keep and a renewed swap still swap", () => {
  for (const text of [
    "swap the venue. actually, let's keep this time",
    "swap the venue. actually, let's keep the original time",
    "swap the venue. scratch that. change the place",
    "oops, let's meet somewhere else. actually, let's keep this time",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: oops-headed non-swaps stay non-swaps", () => {
  for (const text of [
    "oops, let's meet somewhere else if it rains",
    "oops, let's meet somewhere else tomorrow",
    "oops, let's meet somewhere else at 8",
    "oops, let's meet somewhere else and later?",
    "oops, let's meet somewhere else, just kidding",
    "oops, let's not meet somewhere else",
    "oops, should we go somewhere else?",
    "oops, do you want to go somewhere else?",
    "oops, I don't want to go somewhere else",
    "oops, that place works for me",
    "oops, somewhere else would be fine too, that place works",
    "oops, don't change the venue",
    "oops, please don't change the spot",
    "oops, no need to swap the spot, see you there",
    "oops, let's meet somewhere else. never mind",
    "oops, swap the venue. scratch that",
    "oops, let's meet somewhere else. forget it",
    "oops, let's meet somewhere else. Actually, the original venue works for me.",
    "oops, let's meet somewhere else. Actually, let's keep the original place.",
    "oops, let's meet somewhere else. just kidding",
    "oops, let's meet somewhere else. actually, let's keep the original venue",
    "oops, let's meet somewhere else. actually, let's stay with the original spot",
    "whoops, let's meet somewhere else",
    "thanks, let's meet somewhere else",
    "sorry, let's meet somewhere else",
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
  "oops, let's meet somewhere else",
  "oops! let's meet somewhere else",
  "oops, can we meet somewhere else?",
])("an oops-headed somewhere-else request %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("an oops-headed somewhere-else request with a same-reply correction keeps the original venue", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "oops, let's meet somewhere else. Actually, the original venue works for me.");

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test.each([
  ["Swap the venue. Actually, let's keep this time.", true],
  ["Swap the venue. Scratch that. Change the place.", true],
  ["Oops, let's meet somewhere else. Just kidding.", false],
  ["Oops, let's meet somewhere else. Never mind.", false],
])("booked reply %s should swap=%s", async (text, swap) => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId !== originalVenueId).toBe(swap);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});
