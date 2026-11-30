import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

// spec/product/stories.md F54: a T-75m pre-brief carries the arrival landmark;
// spec/meetupCoordination.md, "Map relative meetup minutes to lifecycle phases"
async function bookedMeetup(quietHours: [number, number]) {
  const w = new Mini([
    { id: "a", name: "Anton Q", age: 30, area: "Greenpoint", quietHours, interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] },
    { id: "b", name: "Bnton Q", age: 30, area: "Greenpoint", quietHours: [23, 8] as [number, number], interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] },
  ], { plans: false, arrivalBriefs: true });
  await w.onboard("a", "b");
  const id = w.propose(["a", "b"]);
  await w.answerProbes(["a", "b"]);
  expect(w.net.exportState().opps.find(item => item.id === id)?.stage).toBe("scheduled");
  const meetingAt = Date.UTC(2026, 9, 6, 13, 20);
  const state = w.net.exportState();
  state.opps.find(item => item.id === id)!.meetingAt = meetingAt;
  state.meetups!.meetups.find(item => item.meetupId === id)!.startMs = meetingAt;
  w.net.importState(state);
  return w;
}

function briefs(w: Mini) {
  return w.sent.filter(message => message.to === "a" && /^Heads up for/.test(message.body));
}

test("a pre-brief held by quiet hours goes out when the window opens before the meeting", async () => {
  const w = await bookedMeetup([21, 9]);
  w.clock.set(Date.UTC(2026, 9, 6, 12, 30));
  await w.net.tick(w.clock.now());
  expect(briefs(w)).toEqual([]);
  w.clock.set(Date.UTC(2026, 9, 6, 13, 5));
  await w.net.tick(w.clock.now());
  expect(briefs(w)).toHaveLength(1);
});

test("a pre-brief goes out at once outside quiet hours", async () => {
  const w = await bookedMeetup([23, 8]);
  w.clock.set(Date.UTC(2026, 9, 6, 12, 30));
  await w.net.tick(w.clock.now());
  expect(briefs(w)).toHaveLength(1);
});

test("a pre-brief held past the meeting start does not go out late", async () => {
  const w = await bookedMeetup([21, 10]);
  w.clock.set(Date.UTC(2026, 9, 6, 12, 30));
  await w.net.tick(w.clock.now());
  expect(briefs(w)).toEqual([]);
  w.clock.set(Date.UTC(2026, 9, 6, 14, 5));
  await w.net.tick(w.clock.now());
  expect(briefs(w)).toEqual([]);
});
