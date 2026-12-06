import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

async function deferredWaitingNotice() {
  const w = new Mini([
    { id: "a", name: "Anton Q", age: 30, area: "Greenpoint", quietHours: [21, 10] as [number, number], interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] },
    { id: "b", name: "Bnton Q", age: 30, area: "Greenpoint", quietHours: [21, 9] as [number, number], interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] },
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
  w.clock.set(Date.UTC(2026, 9, 6, 13, 22));
  await w.say("a", "I'm here at the front patio");
  w.clock.set(Date.UTC(2026, 9, 6, 13, 35));
  await w.net.tick(w.clock.now());
  w.clock.set(Date.UTC(2026, 9, 6, 13, 41));
  await w.net.tick(w.clock.now());
  const deferred = w.net.exportState().deferred.filter(item => item.memberId === "a" && /Still haven't heard back/.test(item.body));
  expect(deferred).toHaveLength(1);
  return w;
}

function waitingSends(w: Mini, from: number) {
  return w.sent.slice(from).filter(message => message.to === "a" && /Still haven't heard back/.test(message.body));
}

test("a deferred waiting notice does not go out after the partner checks in", async () => {
  const w = await deferredWaitingNotice();
  w.clock.set(Date.UTC(2026, 9, 6, 13, 50));
  await w.say("b", "I'm here too, at the front patio");
  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 14, 2));
  await w.net.tick(w.clock.now());
  expect(waitingSends(w, beforeTick)).toEqual([]);
});

test("a deferred waiting notice still goes out while the partner is missing", async () => {
  const w = await deferredWaitingNotice();
  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 14, 2));
  await w.net.tick(w.clock.now());
  expect(waitingSends(w, beforeTick)).toHaveLength(1);
});

test("a deferred waiting notice does not go out after the arrival phase ends", async () => {
  const w = await deferredWaitingNotice();
  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 14, 30));
  await w.net.tick(w.clock.now());
  expect(waitingSends(w, beforeTick)).toEqual([]);
});

test.each([
  { start: "10:00", meetingAt: Date.UTC(2026, 9, 7, 14), tickFrom: Date.UTC(2026, 9, 7, 12, 20), briefs: [["b", "2026-10-07T12:30:00.000Z"], ["a", "2026-10-07T13:00:00.000Z"]] },
  { start: "9:15", meetingAt: Date.UTC(2026, 9, 7, 13, 15), tickFrom: Date.UTC(2026, 9, 7, 11, 35), briefs: [["b", "2026-10-07T12:00:00.000Z"], ["a", "2026-10-07T13:00:00.000Z"]] },
  { start: "8:50", meetingAt: Date.UTC(2026, 9, 7, 12, 50), tickFrom: Date.UTC(2026, 9, 7, 11, 10), briefs: [["b", "2026-10-07T12:00:00.000Z"]] },
  { start: "10:00, first tick 25 minutes before", meetingAt: Date.UTC(2026, 9, 7, 14), tickFrom: Date.UTC(2026, 9, 7, 13, 35), briefs: [] },
  { start: "9:15, a says I'm here", meetingAt: Date.UTC(2026, 9, 7, 13, 15), tickFrom: Date.UTC(2026, 9, 7, 11, 35), texts: [["a", Date.UTC(2026, 9, 7, 12, 58), "I'm here"]], briefs: [["b", "2026-10-07T12:00:00.000Z"]] },
  { start: "9:15, a says on my way", meetingAt: Date.UTC(2026, 9, 7, 13, 15), tickFrom: Date.UTC(2026, 9, 7, 11, 35), texts: [["a", Date.UTC(2026, 9, 7, 12, 50), "on my way"]], briefs: [["b", "2026-10-07T12:00:00.000Z"]] },
  { start: "9:15, a says running late", meetingAt: Date.UTC(2026, 9, 7, 13, 15), tickFrom: Date.UTC(2026, 9, 7, 11, 35), texts: [["a", Date.UTC(2026, 9, 7, 12, 50), "running 10 min late"]], briefs: [["b", "2026-10-07T12:00:00.000Z"]] },
  { start: "9:15, a says the place is closed", meetingAt: Date.UTC(2026, 9, 7, 13, 15), tickFrom: Date.UTC(2026, 9, 7, 11, 35), texts: [["a", Date.UTC(2026, 9, 7, 12, 58), "it's closed"]], briefs: [["b", "2026-10-07T12:00:00.000Z"]] },
  { start: "9:15, b says on my way", meetingAt: Date.UTC(2026, 9, 7, 13, 15), tickFrom: Date.UTC(2026, 9, 7, 11, 35), texts: [["b", Date.UTC(2026, 9, 7, 12, 50), "on my way"]], briefs: [["b", "2026-10-07T12:00:00.000Z"], ["a", "2026-10-07T13:00:00.000Z"]] },
] as { start: string; meetingAt: number; tickFrom: number; texts?: [string, number, string][]; briefs: string[][] }[])("a pre-brief held by quiet hours goes out when they end, once per member (start $start)", async ({ meetingAt, tickFrom, texts = [], briefs: expected }) => {
  const w = new Mini([
    { id: "a", name: "Anton Q", age: 30, area: "Greenpoint", quietHours: [21, 9] as [number, number], interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] },
    { id: "b", name: "Bnton Q", age: 30, area: "Greenpoint", quietHours: [21, 8] as [number, number], interests: ["climbing", "hiking"], skills: ["belaying"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] },
  ], { plans: false, arrivalBriefs: true });
  await w.onboard("a", "b");
  const id = w.propose(["a", "b"]);
  await w.answerProbes(["a", "b"]);
  const state = w.net.exportState();
  state.opps.find(item => item.id === id)!.meetingAt = meetingAt;
  state.meetups!.meetups.find(item => item.meetupId === id)!.startMs = meetingAt;
  w.net.importState(state);
  w.clock.set(tickFrom);
  const from = w.mark();
  while (w.clock.now() < meetingAt + 15 * 60_000) {
    w.clock.advance(60_000);
    for (const [member, at, body] of texts) if (at === w.clock.now()) await w.say(member, body);
    await w.net.tick(w.clock.now());
  }
  const briefs = w.sent.slice(from).filter(message => message.meta.proposalId === id && /Heads up for/.test(message.body));
  expect(briefs.map(message => [message.to, new Date(message.t).toISOString()])).toEqual(expected);
});
