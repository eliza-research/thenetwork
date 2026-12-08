import { expect, test } from "vitest";
import { Mini } from "./mini.ts";
import { explicitBookingCancellation } from "../src/network.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

const climber = { id: "a", name: "Alice Able", age: 30, interests: ["climbing"] };
const belayer = { id: "b", name: "Boris Bell", age: 32, interests: ["climbing"], skills: ["climbing_belay"], shareable: true };

async function bookedPair() {
  const x = new Mini([climber, belayer], { seed: 1, inlineJudge: holdEveryItem.inline, onboardingRequests: false });
  await x.onboard("a", "b");
  await x.say("a", "Find me a climbing partner.");
  const request = x.net.exportState().requests.at(-1)!;
  const oppId = request.oppId!;
  await x.net.tick(x.clock.now());
  expect(x.net.review(oppId, "approve", { reviewer: "sim_staff" })).toBe(true);
  expect(await x.runUntil(() => x.probed("a"))).toBe(true);
  await x.say("a", "Yes, that works for me.");
  expect(await x.runUntil(() => x.probed("b"))).toBe(true);
  await x.say("b", "Yes, that works for me.");
  expect(await x.runUntil(() => x.meetings.length === 1)).toBe(true);
  return { x, oppId };
}

test("an attendance refusal naming the booked start cancels the meeting", async () => {
  const { x, oppId } = await bookedPair();
  await x.say("a", "I can't make Saturday 10 AM");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");
  expect(x.sent.filter(s => s.to === "b").map(s => s.body)).toContain("Quick update: this one is off now, sorry about that. I'll look for another time.");
});

test("an attendance refusal naming a start with no matching booking reports none and leaves the booking", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  await x.say("a", "Sorry, I can't come Sunday 10 AM");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toContain("I couldn't find a matching upcoming meeting.");
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});

test("an attendance refusal naming the same day at a different time leaves the booking", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  await x.say("a", "I can't make it Saturday at 10 PM");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toContain("I couldn't find a matching upcoming meeting.");
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});

test("an attendance refusal naming a time that cannot be read leaves the booking and asks for the start", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  await x.say("a", "I can't make Saturday 13:00 PM");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body).some(body => body.includes("Which meeting should I cancel?"))).toBe(true);
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});

test("a bare clock time matches the booked start at either reading", async () => {
  expect(explicitBookingCancellation("I can't make it Saturday at 7:00")).toEqual({ day: "saturday", time: "07:00", altTime: "19:00" });
  expect(explicitBookingCancellation("I can't make it Saturday at 19:00")).toEqual({ day: "saturday", time: "19:00" });
  const { x, oppId } = await bookedPair();
  await x.say("a", "I can't make it Saturday at 10:00");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");
});

test("a greeting-headed cancellation reads the same as the bare form", () => {
  expect(explicitBookingCancellation("hey, cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("hi, cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("hello, cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("hey, cancel my meeting on 2026-12-10 at 18:00")).toEqual({ localStart: "2026-12-10 18:00" });
  expect(explicitBookingCancellation("hey, cancel my meeting tomorrow")).toEqual({ day: "tomorrow" });
  expect(explicitBookingCancellation("hey, I can't make it to my meeting on 2026-12-10 at 18:00")).toEqual({ localStart: "2026-12-10 18:00" });
  expect(explicitBookingCancellation("hey, I need to cancel")).toEqual({});
  expect(explicitBookingCancellation("hey, I have to bail")).toEqual({});
  expect(explicitBookingCancellation("hey, cancel my meeting on Saturday")).toEqual({ day: "saturday" });
  expect(explicitBookingCancellation("hi, I can't make it Saturday at 7:00")).toEqual({ day: "saturday", time: "07:00", altTime: "19:00" });
  expect(explicitBookingCancellation("hey, sorry, cancel my meeting tomorrow")).toEqual({ day: "tomorrow" });
  expect(explicitBookingCancellation("hey! cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("hey. cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("hey. I can't come Sunday 10 AM")).toEqual({ day: "sunday", time: "10:00" });
  expect(explicitBookingCancellation("hi. I can't make it Saturday at 7:00")).toEqual({ day: "saturday", time: "07:00", altTime: "19:00" });
});

test("a greeting-headed non-cancellation stays unread", () => {
  expect(explicitBookingCancellation("hey, I'm not cancelling")).toBeUndefined();
  expect(explicitBookingCancellation("hey, tell them I can't make it")).toBeUndefined();
  expect(explicitBookingCancellation("hey, if I can't make it, start without me")).toBeUndefined();
  expect(explicitBookingCancellation("hey, can you cancel it for someone else")).toBeUndefined();
  expect(explicitBookingCancellation("hey, I can't make it if it rains")).toBeUndefined();
  expect(explicitBookingCancellation("hey. I'm not cancelling")).toBeUndefined();
  expect(explicitBookingCancellation("hey. tell them I can't make it")).toBeUndefined();
});

test("a greeting-headed refusal naming the booked start cancels the meeting", async () => {
  const { x, oppId } = await bookedPair();
  await x.say("a", "Hey, I can't make it Saturday at 10:00");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");
  expect(x.sent.filter(s => s.to === "b").map(s => s.body)).toContain("Quick update: this one is off now, sorry about that. I'll look for another time.");
});

test("a greeting-headed refusal naming a start with no matching booking reports none and leaves the booking", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  await x.say("a", "Hey, I can't come Sunday 10 AM");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toContain("I couldn't find a matching upcoming meeting.");
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});

test("a period-separated greeting-headed refusal naming a start with no matching booking reports none and leaves the booking", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  await x.say("a", "Hey. I can't come Sunday 10 AM");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toContain("I couldn't find a matching upcoming meeting.");
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});

test("a bare clock time matching neither reading leaves the booking", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  await x.say("a", "I can't make it Saturday at 10:30");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toContain("I couldn't find a matching upcoming meeting.");
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});
