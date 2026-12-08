import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { parseNamedRescheduleRequest, parseNaturalRescheduleRequest, parseRescheduleCommand } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

// spec/meetingReschedule.md, "An explicit request names the existing and proposed start in the local time shown for the booking."
const NOW = Date.parse("2026-12-10T12:00:00Z");
const ORIGINAL_AT = Date.parse("2026-12-12T19:00:00Z");
const PROPOSED_AT = Date.parse("2026-12-13T19:00:00Z");
const TZ = "America/New_York";
const BOOKINGS = [{ meetingAt: ORIGINAL_AT }];
const EXPECTED = { kind: "request", originalAt: ORIGINAL_AT, proposedAt: PROPOSED_AT } as const;

const weekday = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long" }).format(new Date(at));

describe("natural reschedule request with a sorry head", () => {
  test("a sorry-headed request names the same existing and proposed starts as the bare request", () => {
    for (const text of [
      "sorry, move my meeting from Saturday to Sunday",
      "so sorry, move my meeting from Saturday to Sunday",
      "very sorry, move my meeting from Saturday to Sunday",
      "i'm sorry, move my meeting from Saturday to Sunday",
      "I am sorry, move my meeting from Saturday to Sunday",
      "sorry, can we move Saturday to Sunday?",
      "sorry, push Saturday to Sunday",
      "sorry! move my meeting from Saturday to Sunday",
      "sorry. move my meeting from Saturday to Sunday",
      "sorry move my meeting from Saturday to Sunday",
      "sorry, reschedule my meeting from Saturday to Sunday",
      "sorry, move my meeting to Sunday",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toEqual(EXPECTED);
    }
    for (const text of [
      "sorry, move my meeting from Saturday to Sunday",
      "so sorry, move my meeting from Saturday to Sunday",
      "i'm sorry, move my meeting from Saturday to Sunday",
      "sorry, can we move Saturday to Sunday?",
      "sorry, push Saturday to Sunday",
      "sorry, reschedule my meeting from Saturday to Sunday",
    ]) {
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
    }
  });

  test("a quoted, conditional, or refused sorry-headed request stays unread", () => {
    for (const text of [
      "sorry, she said move my meeting from Saturday to Sunday",
      "sorry, move my meeting from Saturday to Sunday if it rains",
      "sorry, don't move my meeting from Saturday to Sunday",
      "sorry! don't move my meeting from Saturday to Sunday",
      "sorry, I don't want to move Saturday to Sunday",
      "sorry, move my meeting from Saturday to Sunday, just kidding",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
    }
  });

  test("a sorry head alone, or on a non-request, stays unread", () => {
    for (const text of [
      "sorry",
      "sorry,",
      "sorry, I love Saturday",
      "sorryday, move my meeting from Saturday to Sunday",
      "sorry, cancel my meeting",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toBeUndefined();
    }
  });

  test("Mini end-to-end: a sorry-headed request opens a reschedule offer for the other member", async () => {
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
    const from = weekday(meetingAt);
    const to = weekday(meetingAt + DAY);
    await w.say("a", `sorry, move my meeting from ${from} to ${to}`);
    await w.run(HOUR);
    const offer = w.to("b").find(m => m.body.includes("Reply RESCHEDULE YES"));
    expect(offer, JSON.stringify({ to: w.to("b"), log: w.log("send_refused") })).toBeDefined();
    expect(w.net.exportState().opps.find(o => o.id === id)?.reschedule).toBeDefined();
  });

  test.each(["our", "my"])("Mini end-to-end: a sorry-headed single-booking request opens a reschedule offer for the other member (%s)", async (owner) => {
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
    const to = weekday(meetingAt + DAY);
    const text = "sorry, move " + owner + " meeting to " + to;
    await w.say("a", text);
    await w.run(HOUR);
    const offer = w.to("b").find(m => m.body.includes("Reply RESCHEDULE YES"));
    expect(offer, text + " should send a reschedule offer").toBeDefined();
    expect(w.net.exportState().opps.find(o => o.id === id)?.reschedule).toBeDefined();
  });
});
