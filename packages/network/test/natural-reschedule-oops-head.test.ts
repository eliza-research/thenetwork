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

describe("natural reschedule request with an oops head", () => {
  test("an oops-headed request names the same existing and proposed starts as the bare request", () => {
    for (const text of [
      "oops, move my meeting from Saturday to Sunday",
      "oops, can we move Saturday to Sunday?",
      "oops, push Saturday to Sunday",
      "oops! move my meeting from Saturday to Sunday",
      "oops. move my meeting from Saturday to Sunday",
      "oops move my meeting from Saturday to Sunday",
      "Oops, move my meeting from Saturday to Sunday",
      "oops, reschedule my meeting from Saturday to Sunday",
      "oops, change my meeting from Saturday to Sunday",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toEqual(EXPECTED);
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toEqual(EXPECTED);
    }
    // "at 3pm" names a different proposed clock time than the 19:00Z anchor, so check kind only.
    for (const text of ["oops, shift Saturday to Sunday at 3pm"]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })?.kind).toBe("request");
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })?.kind).toBe("request");
    }
    for (const text of [
      "oops, move my meeting to tomorrow at 3pm",
      "oops, move my meeting to Sunday",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })?.kind).toBe("request");
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })?.kind).toBe("request");
    }
  });

  test("a quoted, conditional, or refused oops-headed request stays unread", () => {
    for (const text of [
      "oops, she said move my meeting from Saturday to Sunday",
      "oops, move my meeting from Saturday to Sunday if it rains",
      "oops, don't move my meeting from Saturday to Sunday",
      "oops! don't move my meeting from Saturday to Sunday",
      "oops, I don't want to move Saturday to Sunday",
      "oops, move my meeting from Saturday to Sunday, just kidding",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
    }
  });

  test("an oops head alone, or on a non-request, stays unread", () => {
    for (const text of [
      "oops",
      "oops,",
      "oops, I love Saturday",
      "oopsday, move my meeting from Saturday to Sunday",
      "oops, cancel my meeting",
    ]) {
      expect(parseNaturalRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseNamedRescheduleRequest(text, { now: NOW, receivedAt: NOW, tz: TZ, bookings: BOOKINGS })).toBeUndefined();
      expect(parseRescheduleCommand(text, TZ, { now: NOW, bookings: BOOKINGS })).toBeUndefined();
    }
  });

  test("Mini end-to-end: an oops-headed request opens a reschedule offer for the other member", async () => {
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
    await w.say("a", `oops, move my meeting from ${from} to ${to}`);
    await w.run(HOUR);
    const offer = w.to("b").find(m => m.body.includes("Reply RESCHEDULE YES"));
    expect(offer, JSON.stringify({ to: w.to("b"), log: w.log("send_refused") })).toBeDefined();
    expect(w.net.exportState().opps.find(o => o.id === id)?.reschedule).toBeDefined();
  });

  // The "my" single-booking form stays unread end to end on this base: parseNamedRescheduleRequest
  // only accepts the with-origin form and parseNaturalReschedule's cue does not match "move my".
  // That gap is the same bare as oops-headed and is already fixed by open #1981, so it is not
  // claimed here; only "our" (which the cue matches) is exercised end to end.
  test("Mini end-to-end: an oops-headed single-booking request opens a reschedule offer for the other member (our)", async () => {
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
    const text = "oops, move our meeting to " + to;
    await w.say("a", text);
    await w.run(HOUR);
    const offer = w.to("b").find(m => m.body.includes("Reply RESCHEDULE YES"));
    expect(offer, text + " should send a reschedule offer").toBeDefined();
    expect(w.net.exportState().opps.find(o => o.id === id)?.reschedule).toBeDefined();
  });
});
