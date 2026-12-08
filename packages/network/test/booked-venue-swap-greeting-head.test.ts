// spec/product/stories.md, "Story F53 — Match across five launch cities, suggest one
// red-line-safe venue, and pivot cleanly": a matched member "lets me swap cleanly
// without endless back-and-forth", with at most three venue pivots per scheduling round.
import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { venueSwapIntent } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("unit: greeting-headed somewhere-else requests are venue swaps", () => {
  for (const text of [
    "hey, let's meet somewhere else",
    "hi, let's meet somewhere else",
    "hello, let's meet somewhere else",
    "hey there, let's meet somewhere else",
    "hi there, let's meet somewhere else",
    "hello there, let's meet somewhere else",
    "hey, can we meet somewhere else?",
    "hi, can we meet somewhere else?",
    "hey, let's go somewhere else",
    "hey, meet somewhere else",
    "hey, go somewhere else",
    "Hey! Let's meet somewhere else",
    "hey let's meet somewhere else",
    "HEY — let's meet somewhere else",
    "hey, let's meet somewhere else please",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: bare somewhere-else requests still swap", () => {
  for (const text of [
    "let's meet somewhere else",
    "can we meet somewhere else?",
    "let's go somewhere else",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: greeting-headed venue-change keywords still swap", () => {
  for (const text of [
    "hey, somewhere quieter",
    "hey, swap the venue",
    "hey, change the place",
    "hey, a different place please",
    "hey, swap the venue — never mind the cost, I'll cover it",
    "swap the venue — never mind the cost, I'll cover it",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: a time-only keep still swaps", () => {
  for (const text of [
    "let's meet somewhere else. actually, let's keep this time",
    "let's meet somewhere else. actually, let's keep the original time",
    "hey, let's meet somewhere else. actually, let's keep this time",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: greeting-headed non-swaps stay non-swaps", () => {
  for (const text of [
    "hey, let's meet somewhere else if it rains",
    "hey, let's meet somewhere else tomorrow",
    "hey, let's meet somewhere else at 8",
    "hey, let's meet somewhere else and later?",
    "hey, let's meet somewhere else, just kidding",
    "hey, let's not meet somewhere else",
    "hey, should we go somewhere else?",
    "hey, do you want to go somewhere else?",
    "hey, I don't want to go somewhere else",
    "hey, that place works for me",
    "hey, somewhere else would be fine too, that place works",
    "hey, don't change the venue",
    "hey, please don't change the spot",
    "hey, no need to swap the spot, see you there",
    "hey, let's meet somewhere else. never mind",
    "hey, swap the venue. scratch that",
    "hey, let's meet somewhere else. forget it",
    "hey, let's meet somewhere else. Actually, the original venue works for me.",
    "hey, let's meet somewhere else. Actually, let's keep the original place.",
    "hey, let's meet somewhere else. actually, let's keep the original venue",
    "hey, let's meet somewhere else. actually, let's stay with the original spot",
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
  "hey, let's meet somewhere else",
  "hi, let's meet somewhere else",
  "hey, can we meet somewhere else?",
])("a greeting-headed somewhere-else request %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a greeting-headed somewhere-else request with a same-reply correction keeps the original venue", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "hey, let's meet somewhere else. Actually, the original venue works for me.");

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test.each([
  "let's meet somewhere else. Actually, let's keep this time.",
  "let's meet somewhere else. Actually, let's keep the original time.",
])("a venue swap can keep the existing time: %s", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  const booking = sim.net.opps.get(oppId)!;
  expect(booking.venueId).not.toBe(originalVenueId);
  expect(booking.meetingAt).toBe(meetingAt);
  expect(booking.stage).toBe("scheduled");
});
