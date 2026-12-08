// spec/product/stories.md, "Story F53 — Match across five launch cities, suggest one
// red-line-safe venue, and pivot cleanly": a matched member "lets me swap cleanly
// without endless back-and-forth", with at most three venue pivots per scheduling round.
import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { venueSwapIntent } from "../src/network.ts";
import { Mini } from "./mini.ts";

test("unit: sorry-headed somewhere-else requests are venue swaps", () => {
  for (const text of [
    "sorry, let's meet somewhere else",
    "so sorry, let's meet somewhere else",
    "very sorry, let's meet somewhere else",
    "I'm sorry, let's meet somewhere else",
    "I am sorry, let's meet somewhere else",
    "I’m sorry, let's meet somewhere else",
    "i'm so sorry, let's meet somewhere else",
    "I am very sorry, let's meet somewhere else",
    "sorry, can we meet somewhere else?",
    "sorry, let's go somewhere else",
    "sorry, meet somewhere else",
    "sorry, go somewhere else",
    "Sorry. Let's meet somewhere else",
    "sorry! let's meet somewhere else",
    "sorry let's meet somewhere else",
    "SORRY — let's meet somewhere else",
    "sorry - let's meet somewhere else",
    "sorry – let's meet somewhere else",
    "sorry, let's meet somewhere else please",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: bare somewhere-else requests still swap", () => {
  for (const text of [
    "let's meet somewhere else",
    "can we meet somewhere else?",
    "let's go somewhere else",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: sorry-headed venue-change keywords still swap", () => {
  for (const text of [
    "sorry, somewhere quieter",
    "sorry, swap the venue",
    "sorry, change the place",
    "sorry, a different place please",
    "sorry, swap the venue — never mind the cost, I'll cover it",
    "swap the venue — never mind the cost, I'll cover it",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: a negated statement about the original venue still swaps", () => {
  for (const text of [
    "swap the venue. the original venue doesn't work for me",
    "sorry, let's meet somewhere else. the original venue doesn't work for me",
    "sorry, let's meet somewhere else. the original venue does not work",
    "sorry, let's meet somewhere else. the original place is not good",
    "sorry, let's meet somewhere else. the original venue isn't great",
    "sorry, let's meet somewhere else. the original venue never works",
  ]) expect(venueSwapIntent(text)).toBe(true);
});

test("unit: sorry-headed non-swaps stay non-swaps", () => {
  for (const text of [
    "sorry, let's meet somewhere else if it rains",
    "sorry, let's meet somewhere else tomorrow",
    "sorry, let's meet somewhere else at 8",
    "sorry, let's meet somewhere else and later?",
    "sorry, let's meet somewhere else, just kidding",
    "sorry, let's not meet somewhere else",
    "sorry, should we go somewhere else?",
    "sorry, do you want to go somewhere else?",
    "sorry, I don't want to go somewhere else",
    "sorry, that place works for me",
    "sorry, somewhere else would be fine too, that place works",
    "sorry, don't change the venue",
    "sorry, please don't change the spot",
    "sorry, no need to swap the spot, see you there",
    "sorry, let's meet somewhere else. never mind",
    "sorry, swap the venue. scratch that",
    "sorry, let's meet somewhere else. forget it",
    "sorry, let's meet somewhere else. Actually, the original venue works for me.",
    "sorry, let's meet somewhere else. Actually, let's keep the original place.",
    "sorry, let's meet somewhere else. the original venue is fine",
    "sorry, let's meet somewhere else. the original place works",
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
  "sorry, let's meet somewhere else",
  "I'm sorry, let's meet somewhere else",
  "sorry, can we meet somewhere else?",
])("a sorry-headed somewhere-else request %s swaps the booked venue", async text => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", text);

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a sorry-headed somewhere-else request with a same-reply correction keeps the original venue", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "sorry, let's meet somewhere else. Actually, the original venue works for me.");

  expect(sim.net.opps.get(oppId)!.venueId).toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});

test("a negative statement about the original venue preserves the swap request", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const originalVenueId = sim.net.opps.get(oppId)!.venueId;

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "Swap the venue. The original venue doesn't work for me.");

  expect(sim.net.opps.get(oppId)!.venueId).not.toBe(originalVenueId);
  expect(sim.net.opps.get(oppId)!.stage).toBe("scheduled");
});
