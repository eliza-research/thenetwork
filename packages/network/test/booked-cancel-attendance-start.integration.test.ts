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

test("a bare clock time matching neither reading leaves the booking", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  await x.say("a", "I can't make it Saturday at 10:30");
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toContain("I couldn't find a matching upcoming meeting.");
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});

test("a sorry-headed cancellation reads the same as the bare form", () => {
  expect(explicitBookingCancellation("sorry, cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("sorry, cancel my meeting on 2026-12-10 at 18:00")).toEqual({ localStart: "2026-12-10 18:00" });
  expect(explicitBookingCancellation("sorry, call off my meeting")).toEqual({});
  expect(explicitBookingCancellation("sorry, please cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("sorry, cancel my date")).toEqual({});
  expect(explicitBookingCancellation("sorry, cancel my meeting.")).toEqual({});
  expect(explicitBookingCancellation("sorry cancel my meeting")).toEqual({});
  expect(explicitBookingCancellation("cancel my meeting, sorry")).toEqual({});
  expect(explicitBookingCancellation("cancel my meeting on 2026-12-10 at 18:00, sorry")).toEqual({ localStart: "2026-12-10 18:00" });
  expect(explicitBookingCancellation("cancel my meeting, sorry.")).toEqual({});
  expect(explicitBookingCancellation("call off my meeting, sorry")).toEqual({});
  expect(explicitBookingCancellation("sorry, cancel my meeting, sorry")).toEqual({});
});

test("a sorry-headed non-cancellation stays unread", () => {
  expect(explicitBookingCancellation("sorry, I'm not cancelling")).toBeUndefined();
  expect(explicitBookingCancellation("sorry, tell them I can't make it")).toBeUndefined();
  expect(explicitBookingCancellation("sorry, if I can't make it, start without me")).toBeUndefined();
  expect(explicitBookingCancellation("sorry, can you cancel it for someone else")).toBeUndefined();
  expect(explicitBookingCancellation("sorry, I can't make it if it rains")).toBeUndefined();
  expect(explicitBookingCancellation("sorry, don't cancel my meeting")).toBeUndefined();
  expect(explicitBookingCancellation("sorry, cancel my meeting if it rains")).toBeUndefined();
  expect(explicitBookingCancellation("cancel my meeting, sorry if it rains")).toBeUndefined();
});

const localStart = (at: number) => {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  const time = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(at);
  return { date, time };
};

test("a sorry-headed cancellation naming the booked start cancels the meeting", async () => {
  const { x, oppId } = await bookedPair();
  const { date, time } = localStart(x.meetings[0]!.at);
  await x.say("a", `Sorry, cancel my meeting on ${date} at ${time}`);
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("closed");
  expect(x.sent.filter(s => s.to === "b").map(s => s.body)).toContain("Quick update: this one is off now, sorry about that. I'll look for another time.");
});

test("a sorry-headed cancellation naming a start with no matching booking reports none and leaves the booking", async () => {
  const { x, oppId } = await bookedPair();
  const before = x.sent.length;
  const { date, time } = localStart(x.meetings[0]!.at + 24 * 60 * 60 * 1000);
  await x.say("a", `Sorry, cancel my meeting on ${date} at ${time}`);
  expect(x.net.exportState().opps.find(o => o.id === oppId)!.stage).toBe("scheduled");
  expect(x.sent.slice(before).filter(s => s.to === "a").map(s => s.body)).toContain("I couldn't find a matching upcoming meeting.");
  expect(x.sent.slice(before).filter(s => s.to === "b")).toHaveLength(0);
});
