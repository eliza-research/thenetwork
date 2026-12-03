import { expect, test } from "vitest";
import { MINUTE } from "@thenetwork/core";
import { Mini } from "./mini.ts";

async function deferredPivot() {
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
  w.clock.set(Date.UTC(2026, 9, 6, 12, 55));
  await w.say("a", "the place is closed");
  const deferred = w.net.exportState().deferred.filter(item => item.memberId === "b");
  expect(deferred.map(item => item.body)).toEqual([
    expect.stringMatching(/closed|moved to|pivot/i),
  ]);
  return w;
}

function pivotSends(w: Mini, from: number) {
  return w.sent.slice(from).filter(message => message.to === "b"
    && /closed|moved to|pivot/i.test(message.body));
}

test("a deferred backup-pivot notice does not go out after the arrival phase ends", async () => {
  const w = await deferredPivot();
  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 14, 30));
  await w.net.tick(w.clock.now());
  expect(pivotSends(w, beforeTick)).toEqual([]);
});

test("a deferred backup-pivot notice still goes out inside the arrival phase", async () => {
  const w = await deferredPivot();
  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 13, 40));
  await w.net.tick(w.clock.now());
  expect(pivotSends(w, beforeTick)).toHaveLength(1);
});

test("a deferred backup-pivot notice does not go out after the recipient drops out", async () => {
  const w = await deferredPivot();
  const state = w.net.exportState();
  state.meetups!.meetups[0]!.confirmed = ["a"];
  w.net.importState(state);
  const beforeTick = w.mark();
  w.clock.set(Date.UTC(2026, 9, 6, 13, 40));
  await w.net.tick(w.clock.now());
  expect(pivotSends(w, beforeTick)).toEqual([]);
});

test.each(["answers", "silent"] as const)("a backup-pivot notice held by the conversation streak reaches the member after a reply, inside the arrival phase (%s)", async mode => {
  const ids = ["a", "b"];
  const w = new Mini(ids.map((id, i) => ({
    id, name: ["Ana Diaz", "Ben Ito"][i]!, age: 30, area: "Greenpoint",
    interests: ["climbing", "hiking"], skills: ["belaying"],
  })), { plans: false, growth: false });
  await w.onboard(...ids);
  const id = w.propose(ids);
  await w.answerProbes(ids);
  const meetingAt = w.net.exportState().opps.find(item => item.id === id)!.meetingAt!;
  const lastIn = w.mark();
  expect(await w.runUntil(() => w.to("b", lastIn).some(s => s.body.startsWith("Still good for")), meetingAt - w.clock.now())).toBe(true);
  const minutes = async (n: number) => { for (let i = 0; i < n; i++) { w.clock.advance(MINUTE); await w.net.tick(w.clock.now()); } };
  await minutes(Math.ceil((meetingAt - 10 * MINUTE - w.clock.now()) / MINUTE));
  expect(w.net.memberList().find(m => m.id === "b")?.outbound).toBe(3);
  const backup = w.net.exportState().meetups!.meetups.find(item => item.meetupId === id)!.backupVenueId;
  const before = w.mark();
  await w.say("a", "the place is closed");
  expect(w.net.exportState().meetups!.meetups.find(item => item.meetupId === id)!.activeVenueId).toBe(backup);
  expect(w.to("b", before)).toEqual([]);
  await minutes(2);
  if (mode === "answers") await w.say("b", "ok");
  await minutes(Math.ceil((meetingAt - w.clock.now()) / MINUTE) + 60);
  const pivots = w.to("b", before).filter(s => s.meta.type === "venue_pivot");
  if (mode === "silent") expect(pivots).toEqual([]);
  else {
    expect(pivots).toHaveLength(1);
    expect(pivots[0]!.t).toBeLessThan(meetingAt);
  }
  expect(w.net.exportState().deferred.filter(d => d.memberId === "b" && d.o.hook?.t === "meetup_pivot")).toEqual([]);
  expect(w.log("send_held").filter(l => l.detail.memberId === "b" && l.detail.reason === "conversation_streak")).toHaveLength(1);
});
