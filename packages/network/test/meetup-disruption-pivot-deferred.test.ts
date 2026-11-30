import { expect, test } from "vitest";
import { DAY, MINUTE } from "@thenetwork/core";
import { Mini } from "./mini.ts";

async function setupDisruptionPivot() {
  const sim = new Mini(
    [
      { id: "r1", name: "Iris Park", age: 29, area: "Mission", interests: ["coffee", "books"], skills: ["writing"], quietHours: [23, 7] },
      { id: "r2", name: "Owen Cruz", age: 32, area: "Hayes Valley", interests: ["coffee", "books"], skills: ["editing"], quietHours: [23, 7] },
    ],
    { city: "sf", engine: { cities: ["sf"] }, arrivalBriefs: true },
  );
  for (const m of sim.members) m.homeCity = "sf";
  for (const p of sim.presence) p.city = "sf";
  await sim.onboard("r1", "r2");
  const oppId = sim.propose(["r1", "r2"], { category: "social", objective: "Morning coffee chat" });
  await sim.runUntil(() => sim.net.opps.has(oppId), 2 * DAY);
  await sim.answerProbes(["r1", "r2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  expect(opp.backupVenueId).toBeDefined();
  const backup = sim.net.venues.getVenue(opp.backupVenueId!)!;
  const meetingAt = Date.UTC(2026, 9, 6, 16, 10);
  const state = sim.net.exportState();
  state.opps.find(item => item.id === oppId)!.meetingAt = meetingAt;
  const meetupRow = state.meetups!.meetups.find(item => item.meetupId === oppId)!;
  meetupRow.startMs = meetingAt;
  meetupRow.backupVenueId = undefined;
  sim.net.importState(state);

  sim.members.find(m => m.id === "r2")!.prefs.quietHours = [0, 23];
  sim.clock.set(meetingAt - 12 * MINUTE);
  await sim.say("r1", "The cafe is closed today!");
  return { sim, oppId, backup, meetingAt };
}

test("a fallback venue disruption pivot syncs coordinator state and suppresses stale deferred notices", async () => {
  const afterClose = await setupDisruptionPivot();
  const closedMeetup = afterClose.sim.net.meetups.getMeetup(afterClose.oppId)!;
  expect(closedMeetup.activeVenueId).toBe(afterClose.backup.id);
  expect(closedMeetup.pivoted).toBe(true);
  expect(afterClose.sim.net.meetups.backupPivotNoticeCurrent(afterClose.oppId, afterClose.backup.id, "r2", afterClose.sim.clock.now())).toBe(true);

  const deferredPivot = afterClose.sim.net.exportState().deferred.find(
    d => d.memberId === "r2" && d.meta.proposalId === afterClose.oppId && d.meta.type === "venue_pivot" && /Quick pivot:/i.test(d.body),
  );
  expect(deferredPivot?.o.hook).toEqual({ t: "meetup_pivot", oppId: afterClose.oppId, venueId: afterClose.backup.id });

  const r2Mark = afterClose.sim.mark();
  afterClose.sim.members.find(m => m.id === "r2")!.prefs.quietHours = [23, 7];
  afterClose.sim.clock.set(afterClose.meetingAt + 50 * MINUTE);
  await afterClose.sim.net.tick(afterClose.sim.clock.now());
  const lateForR2 = afterClose.sim.sent.slice(r2Mark).filter(s => s.to === "r2" && s.meta.proposalId === afterClose.oppId && s.meta.type === "venue_pivot");
  expect(lateForR2).toEqual([]);

  const whileOpen = await setupDisruptionPivot();
  const openMark = whileOpen.sim.mark();
  whileOpen.sim.members.find(m => m.id === "r2")!.prefs.quietHours = [23, 7];
  whileOpen.sim.clock.set(whileOpen.meetingAt - 2 * MINUTE);
  await whileOpen.sim.net.tick(whileOpen.sim.clock.now());
  const deliveredForR2 = whileOpen.sim.sent.slice(openMark).filter(s => s.to === "r2" && s.meta.proposalId === whileOpen.oppId && s.meta.type === "venue_pivot");
  expect(deliveredForR2).toHaveLength(1);
  expect(deliveredForR2[0]!.body).toContain(whileOpen.backup.name);
  expect(deliveredForR2[0]!.body).not.toContain("don't have a verified backup");

  const meetup = whileOpen.sim.net.meetups.getMeetup(whileOpen.oppId)!;
  meetup.venueAddress = "123 Closed Primary St";
  meetup.arrivalLandmark = "old awning";
  expect(whileOpen.sim.net.meetups.applyBackupPivot(whileOpen.oppId, { id: "backup-minimal", name: "Backup Minimal" })).toBe(true);
  expect(meetup.venueAddress).toBeUndefined();
  expect(meetup.arrivalLandmark).toBeUndefined();
});
