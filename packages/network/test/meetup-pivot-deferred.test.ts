import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

test("a deferred backup-pivot notice does not go out after the arrival phase ends", async () => {
  const pair = ["a", "b"];
  const w = new Mini(pair.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", quietHours: [21, 9] as [number, number],
    interests: ["climbing", "hiking"], skills: ["belaying"],
    wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), { plans: false, arrivalBriefs: true });
  await w.onboard(...pair);
  const id = w.propose(pair);
  await w.answerProbes(pair);
  expect(w.net.exportState().opps.find(item => item.id === id)?.stage).toBe("scheduled");
  const meetingAt = Date.UTC(2026, 9, 6, 13, 20);
  const state = w.net.exportState();
  state.opps.find(item => item.id === id)!.meetingAt = meetingAt;
  state.meetups!.meetups.find(item => item.meetupId === id)!.startMs = meetingAt;
  w.net.importState(state);

  // 25 minutes before the start, a reports the venue closed; b is still in quiet hours.
  w.clock.set(Date.UTC(2026, 9, 6, 12, 55));
  await w.say("a", "the place is closed");
  const deferred = w.net.exportState().deferred.filter(item => item.memberId === "b");
  expect(deferred.map(item => item.body)).toEqual([
    expect.stringMatching(/closed|moved to|pivot/i),
  ]);

  // The arrival phase ends 45 minutes after the start; the stale pivot notice must not go out.
  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 14, 30));
  await w.net.tick(w.clock.now());
  const pivotSends = w.sent.slice(beforeTick).filter(message => message.to === "b"
    && /closed|moved to|pivot/i.test(message.body));
  expect(pivotSends).toEqual([]);
});

test("a deferred backup-pivot notice still goes out inside the arrival phase", async () => {
  const pair = ["a", "b"];
  const w = new Mini(pair.map(id => ({
    id, name: `${id.toUpperCase()}nton Q`, age: 30, area: "Greenpoint", quietHours: [21, 9] as [number, number],
    interests: ["climbing", "hiking"], skills: ["belaying"],
    wants: [{ objective: "find climbing partners", category: "hobby" as const }],
  })), { plans: false, arrivalBriefs: true });
  await w.onboard(...pair);
  const id = w.propose(pair);
  await w.answerProbes(pair);
  const meetingAt = Date.UTC(2026, 9, 6, 13, 20);
  const state = w.net.exportState();
  state.opps.find(item => item.id === id)!.meetingAt = meetingAt;
  state.meetups!.meetups.find(item => item.meetupId === id)!.startMs = meetingAt;
  w.net.importState(state);

  w.clock.set(Date.UTC(2026, 9, 6, 12, 55));
  await w.say("a", "the place is closed");
  expect(w.net.exportState().deferred.filter(item => item.memberId === "b")).toHaveLength(1);

  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 13, 40));
  await w.net.tick(w.clock.now());
  const pivotSends = w.sent.slice(beforeTick).filter(message => message.to === "b"
    && /closed|moved to|pivot/i.test(message.body));
  expect(pivotSends).toHaveLength(1);
});
