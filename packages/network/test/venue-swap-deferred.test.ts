import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { localBookingStart } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

function nextUtcHour(afterMs: number, utcHour: number): number {
  const d = new Date(afterMs);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), utcHour, 0, 0, 0);
  if (t <= afterMs) t += DAY;
  return t;
}

async function setupBookedLaMeetup(peerQuietHours: [number, number]) {
  const w = new Mini([], { city: "la", engine: { cities: ["la"] }, plans: false });
  const specs: Array<[string, string, string, [number, number]]> = [
    ["a", "Nora Kim", "Silver Lake", [23, 7]],
    ["b", "Omar Reed", "Echo Park", peerQuietHours],
  ];
  for (const [id, name, area, quietHours] of specs) {
    w.members.push({
      id, name, homeCity: "la", state: "normal", joinedAt: w.clock.now(), age: 29, unansweredProactive: 0,
      prefs: { categoriesOptIn: ["social", "hobby"], quietHours, romanceOptIn: false, formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false },
    });
    w.presence.push({ memberId: id, city: "la", type: "home", areas: [area] });
  }
  await w.onboard("a", "b");
  const oppId = w.propose(["a", "b"], { category: "social", objective: "Coffee hangout" });
  await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
  await w.answerProbes(["a", "b"]);
  const opp = w.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  return { w, oppId, opp };
}

async function triggerDeferredSwap(w: Mini, opp: NonNullable<ReturnType<Mini["net"]["opps"]["get"]>>, swapAt: number) {
  w.clock.set(swapAt);
  const bBefore = w.to("b").length;
  await w.say("a", "Too loud there, can we do somewhere quieter instead?");
  expect(w.log("venue_swapped")).toHaveLength(1);
  const swappedVenue = opp.venue!;
  expect(w.to("b").slice(bBefore).some(m => m.body.includes(swappedVenue))).toBe(false);
  return { bBefore, swappedVenue };
}

describe("deferred partner venue-swap notice", () => {
  test("replaces a deferred swap notice with the current venue in the reschedule update", async () => {
    const { w, opp } = await setupBookedLaMeetup([22, 10]);
    const offerAt = nextUtcHour(w.clock.now(), 18);
    const swapAt = nextUtcHour(offerAt + HOUR, 6);
    const originalAt = swapAt + 14 * HOUR;
    const proposedAt = originalAt + 2 * HOUR;
    opp.meetingAt = originalAt;
    w.clock.set(offerAt);

    const req = `RESCHEDULE ${localBookingStart(originalAt, "America/Los_Angeles")} TO ${localBookingStart(proposedAt, "America/Los_Angeles")}`;
    await w.say("b", req);
    await w.run(HOUR);
    const offerA = w.to("a").find(m => m.body.includes("Reply RESCHEDULE YES"))?.body.match(/RESCHEDULE YES [a-p]{16}/)?.[0];
    const offerB = w.to("b").find(m => m.body.includes("Reply RESCHEDULE YES"))?.body.match(/RESCHEDULE YES [a-p]{16}/)?.[0];
    expect(offerA).toBeDefined();
    expect(offerB).toBeDefined();
    await w.say("b", offerB!);

    const { swappedVenue } = await triggerDeferredSwap(w, opp, swapAt);

    w.clock.set(swapAt + 10 * 60_000);
    const beforeCommit = w.to("b").length;
    await w.say("a", offerA!);
    expect(opp.meetingAt).toBe(proposedAt);
    expect(opp.scheduleRevision).toBe(1);

    w.clock.set(swapAt + 11 * HOUR + 5 * 60_000);
    await w.net.tick(w.clock.now());
    const afterCommit = w.to("b").slice(beforeCommit);
    expect(afterCommit.some(m => m.body.includes("Quick tweak for"))).toBe(false);
    expect(afterCommit.some(m => m.body.includes("at the same place"))).toBe(false);
    expect(afterCommit.some(m => m.body.includes("Everyone agreed. Your meeting is now") && m.body.includes(swappedVenue))).toBe(true);
  });

  test("still delivers a pre-start swap notice even when quiet hours end after start", async () => {
    const { w, opp } = await setupBookedLaMeetup([22, 9]);
    const swapAt = nextUtcHour(w.clock.now(), 6);
    opp.meetingAt = swapAt + 9 * HOUR;

    const { bBefore, swappedVenue } = await triggerDeferredSwap(w, opp, swapAt);

    w.clock.set(swapAt + 10 * HOUR + 5 * 60_000);
    await w.net.tick(w.clock.now());
    expect(w.to("b").slice(bBefore).some(m => m.body.includes(swappedVenue))).toBe(true);
  });

  test("delivers a deferred swap notice when quiet hours end before start and venue and time match", async () => {
    const { w, opp } = await setupBookedLaMeetup([22, 9]);
    const swapAt = nextUtcHour(w.clock.now(), 6);
    opp.meetingAt = swapAt + 14 * HOUR;

    const { bBefore, swappedVenue } = await triggerDeferredSwap(w, opp, swapAt);

    w.clock.set(swapAt + 10 * HOUR + 5 * 60_000);
    await w.net.tick(w.clock.now());
    expect(w.to("b").slice(bBefore).some(m => m.body.includes(swappedVenue))).toBe(true);
  });
});
