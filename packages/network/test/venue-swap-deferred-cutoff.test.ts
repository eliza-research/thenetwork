import { expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { localDateParts, tzForCity } from "../src/outreach.ts";

async function setupBookedLaCoffee(l2QuietHoursForMeetingHour: (meetingHour: number) => [number, number]) {
  const w = new Mini([], { city: "la", engine: { cities: ["la"] }, plans: false });
  for (const [id, name, area] of [["l1", "Nora Kim", "Silver Lake"], ["l2", "Omar Reed", "Echo Park"]] as const) {
    w.members.push({
      id, name, homeCity: "la", state: "normal", joinedAt: w.clock.now(), age: 29, unansweredProactive: 0,
      prefs: { categoriesOptIn: ["social", "hobby"], quietHours: [23, 7], romanceOptIn: false, formats: ["one_to_one"], maxTravelMinutes: 45, onlyWhenAsked: false },
    });
    w.presence.push({ memberId: id, city: "la", type: "home", areas: [area] });
  }
  await w.onboard("l1", "l2");
  const oppId = w.propose(["l1", "l2"], { category: "social", objective: "Coffee hangout" });
  await w.runUntil(() => w.net.opps.has(oppId), 2 * DAY);
  await w.answerProbes(["l1", "l2"]);
  const opp = w.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  expect(opp.meetingAt).toBeDefined();
  const meetingAt = opp.meetingAt!;
  const meetingHour = localDateParts(meetingAt, tzForCity("la")).hour;
  const quiet = l2QuietHoursForMeetingHour(meetingHour);
  w.members.find(m => m.id === "l2")!.prefs.quietHours = quiet;
  const state = w.net.exportState();
  state.members.find(m => m.id === "l2")!.quietHours = quiet;
  w.net.importState(state);
  return { w, oppId, meetingAt };
}

test("a deferred venue swap notice is not sent once the meeting has already started", async () => {
  const { w, oppId, meetingAt } = await setupBookedLaCoffee(h => [(h - 2 + 24) % 24, (h + 1) % 24]);
  await w.run(meetingAt - HOUR - w.clock.now());
  await w.say("l2", "Thanks, looking forward to it.");
  const l2From = w.mark();

  await w.say("l1", "Too loud there, can we do somewhere quieter instead?");
  expect(w.log("venue_swapped")).toHaveLength(1);
  // Notice is deferred while l2 is in quiet hours.
  expect(w.to("l2", l2From).some(m => /Quick tweak for/i.test(m.body))).toBe(false);
  expect(w.net.exportState().deferred.some(d => d.memberId === "l2" && d.o.hook?.t === "venue_swap")).toBe(true);

  // Advance to 1 hour after the meeting started (quiet hours have ended, stage is still "scheduled").
  await w.run(2 * HOUR);
  expect(w.clock.now()).toBeGreaterThanOrEqual(meetingAt);
  expect(w.net.opps.get(oppId)?.stage).toBe("scheduled");
  expect(w.to("l2", l2From).some(m => /Quick tweak for/i.test(m.body))).toBe(false);
});

test("a deferred venue swap notice still sends when quiet hours end before the meeting starts", async () => {
  const { w, oppId, meetingAt } = await setupBookedLaCoffee(h => [(h - 3 + 24) % 24, (h - 1 + 24) % 24]);
  await w.run(meetingAt - 2 * HOUR - w.clock.now());
  await w.say("l2", "Thanks, looking forward to it.");
  const l2From = w.mark();

  await w.say("l1", "Too loud there, can we do somewhere quieter instead?");
  expect(w.log("venue_swapped")).toHaveLength(1);
  expect(w.to("l2", l2From).some(m => /Quick tweak for/i.test(m.body))).toBe(false);
  expect(w.net.exportState().deferred.some(d => d.memberId === "l2" && d.o.hook?.t === "venue_swap")).toBe(true);

  // Advance to 30 minutes before the meeting starts (quiet hours have ended, meeting has not started).
  await w.run(1.5 * HOUR);
  const after = w.net.opps.get(oppId)!;
  expect(w.clock.now()).toBeLessThan(meetingAt);
  expect(w.to("l2", l2From).some(m => /Quick tweak for/i.test(m.body) && m.body.includes(after.venue!))).toBe(true);
});
