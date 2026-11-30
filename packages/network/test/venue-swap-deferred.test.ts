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
  return { w, oppId };
}

describe("deferred partner venue-swap notice currency", () => {
  test("suppresses a deferred partner venue-swap notice once the meeting has started", async () => {
    const { w, oppId } = await setupBookedLaMeetup([22, 9]);
    const opp = w.net.opps.get(oppId)!;
    const swapAt = nextUtcHour(w.clock.now(), 6);
    const meetingAt = swapAt + 9 * HOUR;
    opp.meetingAt = meetingAt;
    w.clock.set(swapAt);

    const bBefore = w.to("b").length;
    await w.say("a", "Too loud there, can we do somewhere quieter instead?");
    expect(w.log("venue_swapped")).toHaveLength(1);
    const swappedVenue = opp.venue!;
    expect(w.to("b").slice(bBefore).some(m => m.body.includes(swappedVenue))).toBe(false);

    w.clock.set(meetingAt + 30 * 60_000);
    await w.net.tick(w.clock.now());
    expect(opp.stage).toBe("scheduled");

    w.clock.set(swapAt + 10 * HOUR + 5 * 60_000);
    await w.net.tick(w.clock.now());
    expect(opp.stage).toBe("scheduled");
    expect(w.to("b").slice(bBefore).some(m => m.body.includes(swappedVenue))).toBe(false);
  });

  test("suppresses a deferred partner venue-swap notice after the meeting is rescheduled to a new time", async () => {
    const { w, oppId } = await setupBookedLaMeetup([22, 10]);
    const opp = w.net.opps.get(oppId)!;
    const offerAt = nextUtcHour(w.clock.now(), 18);
    const swapAt = nextUtcHour(offerAt + HOUR, 6);
    const originalAt = swapAt + 14 * HOUR;
    const proposedAt = originalAt + DAY + HOUR;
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

    w.clock.set(swapAt);
    const bBeforeSwap = w.to("b").length;
    await w.say("a", "Too loud there, can we do somewhere quieter instead?");
    expect(w.log("venue_swapped")).toHaveLength(1);
    const swappedVenue = opp.venue!;
    expect(w.to("b").slice(bBeforeSwap).some(m => m.body.includes(swappedVenue))).toBe(false);

    w.clock.set(swapAt + 10 * 60_000);
    const beforeCommit = w.to("b").length;
    await w.say("a", offerA!);
    expect(opp.meetingAt).toBe(proposedAt);
    expect(opp.scheduleRevision).toBe(1);

    w.clock.set(swapAt + 11 * HOUR + 5 * 60_000);
    await w.net.tick(w.clock.now());
    const afterCommit = w.to("b").slice(beforeCommit);
    expect(afterCommit.some(m => m.body.includes(swappedVenue) && m.meta.type === "scheduling")).toBe(false);
  });

  test("delivers a deferred partner venue-swap notice when quiet hours end before start and venue and time match", async () => {
    const { w, oppId } = await setupBookedLaMeetup([22, 9]);
    const opp = w.net.opps.get(oppId)!;
    const swapAt = nextUtcHour(w.clock.now(), 6);
    const meetingAt = swapAt + 14 * HOUR;
    opp.meetingAt = meetingAt;
    w.clock.set(swapAt);

    const bBefore = w.to("b").length;
    await w.say("a", "Too loud there, can we do somewhere quieter instead?");
    expect(w.log("venue_swapped")).toHaveLength(1);
    const swappedVenue = opp.venue!;
    expect(w.to("b").slice(bBefore).some(m => m.body.includes(swappedVenue))).toBe(false);

    w.clock.set(swapAt + 10 * HOUR + 5 * 60_000);
    await w.net.tick(w.clock.now());
    expect(w.to("b").slice(bBefore).some(m => m.body.includes(swappedVenue))).toBe(true);
  });
});
