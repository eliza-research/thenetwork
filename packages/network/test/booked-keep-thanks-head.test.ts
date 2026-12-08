// spec/opportunityLifecycle.md, "A statement that says the booking need not be cancelled preserves it. A conditional attendance statement cannot cancel on its own."
import { expect, test } from "vitest";
import { HOUR } from "@thenetwork/core";
import { Mini } from "./mini.ts";
import { bookedReplyKeepsMeeting, bookedTextDeclines } from "../src/network.ts";

async function checkInPair() {
  const w = new Mini(["a", "b"].map(id => ({
    id, name: id === "a" ? "Ana Diaz" : "Ben Ito", age: 30, area: "Greenpoint",
    interests: ["climbing", "hiking"], skills: ["belaying"], quietHours: [0, 0] as [number, number],
  })), { plans: false, growth: false });
  await w.onboard("a", "b");
  const id = w.propose(["a", "b"]);
  await w.answerProbes(["a", "b"]);
  const meetingAt = w.meetings[0]!.at;
  w.clock.set(meetingAt - 3 * HOUR);
  await w.net.tick(w.clock.now());
  expect(w.net.memberList().find(m => m.id === "a")?.awaiting).toMatchObject({ kind: "booked", oppId: id });
  return { w, id };
}

test("unit: bare and please-headed keep replies preserve the booking", () => {
  expect(bookedReplyKeepsMeeting("don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("please, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("please don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("sorry, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("I can't make it if it rains")).toBe(true);
});

test("unit: thanks-headed keep replies preserve the booking", () => {
  expect(bookedReplyKeepsMeeting("thanks, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("thank you, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("thanks so much, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("thx, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("ty, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("Thanks! Don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("thanks, there's no need to cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("thanks, we don't need to cancel")).toBe(true);
  expect(bookedReplyKeepsMeeting("thanks, sorry, don't cancel my meeting")).toBe(true);
  expect(bookedReplyKeepsMeeting("thanks, I can't make it if it rains")).toBe(true);
  expect(bookedReplyKeepsMeeting("thanks, I can't make it unless the rain stops")).toBe(true);
  expect(bookedReplyKeepsMeeting("Thanks \u2014 I can't make it if it rains")).toBe(true);
  expect(bookedReplyKeepsMeeting("Thanks. I can't make it if it rains")).toBe(true);
});

test("unit: a thanks-headed keep vetoes a booked decline", () => {
  expect(bookedTextDeclines("thanks, don't cancel my meeting", true)).toBe(false);
  expect(bookedTextDeclines("thanks, I can't make it if it rains", true)).toBe(false);
  expect(bookedTextDeclines("don't cancel my meeting", true)).toBe(false);
});

test("unit: thanks-headed non-keep replies do not preserve the booking", () => {
  expect(bookedReplyKeepsMeeting("thanks, cancel my meeting")).toBe(false);
  expect(bookedReplyKeepsMeeting("thanks, I can't make it Saturday")).toBe(false);
});

test("integration: a thanks-headed conditional reply to the day-of check-in leaves the booking scheduled", async () => {
  const { w, id } = await checkInPair();
  const before = w.mark();
  await w.say("a", "Thanks, I can't make it if it rains");
  expect(w.net.exportState().opps.find(o => o.id === id)?.stage).toBe("scheduled");
  expect(w.sent.slice(before).filter(s => s.to === "b").map(s => s.body)).not.toContain("Quick update: this one is off now, sorry about that. I'll look for another time.");
});

test("integration: a thanks-headed conditional reply with an em dash to the day-of check-in leaves the booking scheduled", async () => {
  const { w, id } = await checkInPair();
  const before = w.mark();
  await w.say("a", "Thanks \u2014 I can't make it if it rains");
  expect(w.net.exportState().opps.find(o => o.id === id)?.stage).toBe("scheduled");
  expect(w.sent.slice(before).filter(s => s.to === "b").map(s => s.body)).not.toContain("Quick update: this one is off now, sorry about that. I'll look for another time.");
});

test("integration: a bare conditional reply to the day-of check-in leaves the booking scheduled", async () => {
  const { w, id } = await checkInPair();
  await w.say("a", "I can't make it if it rains");
  expect(w.net.exportState().opps.find(o => o.id === id)?.stage).toBe("scheduled");
});
