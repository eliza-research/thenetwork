import { describe, expect, test } from "vitest";
import { DAY, HOUR } from "@thenetwork/core";
import { parseNamedRescheduleRequest, parseNaturalRescheduleRequest, parseRescheduleCommand } from "../src/rescheduling.ts";
import { Mini } from "./mini.ts";

// spec/meetingReschedule.md, "An explicit request names the existing and proposed start in the local time shown for the booking."
const NOW = Date.parse("2026-12-10T12:00:00Z");
const ORIGINAL_AT = Date.parse("2026-12-12T19:00:00Z");
const PROPOSED_AT = Date.parse("2026-12-13T19:00:00Z");
const TOMORROW_AT_3PM = Date.parse("2026-12-11T20:00:00Z");
const TZ = "America/New_York";
const BOOKINGS = [{ meetingAt: ORIGINAL_AT }];
const EXPECTED = { kind: "request", originalAt: ORIGINAL_AT, proposedAt: PROPOSED_AT } as const;
const EXPECTED_TOMORROW = { kind: "request", originalAt: ORIGINAL_AT, proposedAt: TOMORROW_AT_3PM } as const;

const weekday = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "long" }).format(new Date(at));

describe("natural reschedule request with a greeting head", () => {
  test("a greeting-headed request names the same existing and proposed starts as the bare request", () => {
    for (const text of [
      "hey, move my meeting from Saturday to Sunday",
      "hi, move my meeting from Saturday to Sunday",
      "hello, move my meeting from Saturday to Sunday",
      "hey there, move my meeting from Saturday to Sunday",
      "hi there, move my meeting from Saturday to Sunday",
      "hello there, move my meeting from Saturday to Sunday",
      "good morning, move my meeting from Saturday to Sunday",
      "good afternoon, move my meeting from Saturday to Sunday",
      "good evening, move my meeting from Saturday to Sunday",
      "hey, can we move Saturday to Sunday?",
      "hi, push Saturday to Sunday",
      "hey! move my meeting from Saturday to Sunday",
      "hey. move my meeting from Saturday to Sunday",
      "hey move my meeting from Saturday to Sunday",
      "hey, reschedule my meeting from Saturday to Sunday",
      "hello there move my meeting from Saturday to Sunday",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toEqual(EXPECTED);
    }
  });

  test("a greeting-headed single-target request names the same starts as the bare request", () => {
    for (const text of [
      "hey, move my meeting to Sunday",
      "hi, move my meeting to tomorrow at 3pm",
    ]) {
      const expected = text.includes("tomorrow") ? EXPECTED_TOMORROW : EXPECTED;
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(expected);
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toEqual(expected);
    }
  });

  test("a quoted, conditional, or refused greeting-headed request stays unread", () => {
    for (const text of [
      "hey, she said move my meeting from Saturday to Sunday",
      "hey, move my meeting from Saturday to Sunday if it rains",
      "hey, don't move my meeting from Saturday to Sunday",
      "hey! don't move my meeting from Saturday to Sunday",
      "hey, I don't want to move Saturday to Sunday",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
    }
  });

  test("a greeting head alone, or on a non-request, stays unread", () => {
    for (const text of [
      "hey",
      "hey,",
      "hey, I love Saturday",
      "heyday, move my meeting from Saturday to Sunday",
      "history, move my meeting from Saturday to Sunday",
      "hey, cancel my meeting",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toBeUndefined();
    }
  });

  test("Mini end-to-end: a greeting-headed request opens a reschedule offer for the other member", async () => {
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
    await w.say("a", `hey, move my meeting from ${from} to ${to}`);
    await w.run(HOUR);
    const offer = w.to("b").find(m => m.body.includes("Reply RESCHEDULE YES"));
    expect(offer, JSON.stringify({ to: w.to("b"), log: w.log("send_refused") })).toBeDefined();
    expect(w.net.exportState().opps.find(o => o.id === id)?.reschedule).toBeDefined();
  });
});
