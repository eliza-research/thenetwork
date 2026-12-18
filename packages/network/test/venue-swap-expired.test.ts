import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { Mini } from "./mini.ts";

async function bookPair() {
  const sim = new Mini([
    { id: "v1", name: "Valerie Cho", age: 31, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "v2", name: "Victor Reyes", age: 32, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friendship", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("v1", "v2");
  await sim.onboard("v1", "v2");
  const oppId = sim.propose(["v1", "v2"]);
  await sim.answerProbes(["v1", "v2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  const meetingAt = opp.meetingAt!;
  return { sim, oppId, meetingAt };
}

test.each([
  ["at exact meeting start", 0],
  ["after meeting start", 10 * MINUTE],
])("venue objection %s does not swap the venue or message the partner", async (_label, offsetMs) => {
  const { sim, oppId, meetingAt } = await bookPair();
  const oppBefore = sim.net.opps.get(oppId)!;
  const originalVenueId = oppBefore.venueId;
  const originalVenue = oppBefore.venue;

  const mark = sim.mark();
  sim.clock.set(meetingAt + offsetMs);
  await sim.say("v1", "that place is too pricey, somewhere cheaper");

  const oppAfter = sim.net.opps.get(oppId)!;
  expect(oppAfter.venueId).toBe(originalVenueId);
  expect(oppAfter.venue).toBe(originalVenue);
  const swapMessages = sim.sent.slice(mark).filter(
    m => m.meta.proposalId === oppId && m.meta.type === "scheduling",
  );
  expect(swapMessages).toEqual([]);
});

test("pre-start venue objection swaps the venue and still delivers a deferred partner swap notice after quiet hours end", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const booking = sim.net.opps.get(oppId)!;
  booking.venueId = "columbus-park";
  booking.venue = "Columbus Park";
  booking.venueArea = "Chinatown";
  booking.venueSuggestion = undefined;
  expect(sim.net.venues.getVenue("columbus-park")).toBeUndefined();
  sim.members.find(m => m.id === "v2")!.prefs.quietHours = [0, 23];

  sim.clock.set(meetingAt - 30 * MINUTE);
  await sim.say("v1", "that spot is way too pricey for me");

  const swappedVenueId = sim.net.opps.get(oppId)!.venueId;
  expect(swappedVenueId).toBe("nyc-high-line-little-island");
  expect(sim.net.venues.getVenue("nyc-high-line-little-island")).toMatchObject({ status: "active", priceTier: 0 });
  const deferredSwaps = sim.net.exportState().deferred.filter(
    d => d.memberId === "v2" && d.o.hook?.t === "venue_swap" && d.o.hook.oppId === oppId,
  );
  expect(deferredSwaps).toHaveLength(1);

  const flushMark = sim.mark();
  sim.members.find(m => m.id === "v2")!.prefs.quietHours = [23, 7];
  sim.clock.set(meetingAt + 30 * MINUTE);
  await sim.net.tick(sim.clock.now());

  const partnerNotices = sim.sent.slice(flushMark).filter(
    m => m.to === "v2" && m.meta.proposalId === oppId && m.meta.type === "scheduling",
  );
  expect(partnerNotices).toHaveLength(1);
  expect(partnerNotices[0]!.body).toContain("Quick tweak for");
});
