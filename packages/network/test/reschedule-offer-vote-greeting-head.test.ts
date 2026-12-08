import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking":
// "An answer identifies the member's own exact offer in a direct turn. ... Each participant,
// including the requester, must explicitly accept the proposed time."
const REF = "abcdefghijklmnop";
const NOW_MS = Date.parse("2026-12-10T12:00:00Z");
const YES_VOTE = { kind: "vote", accepted: true, ref: REF } as const;
const NO_VOTE = { kind: "vote", accepted: false, ref: REF } as const;

describe("reschedule offer vote with a greeting head", () => {
  test("reads a greeting-headed direct yes as the vote on the single open offer", () => {
    for (const text of [
      "hey, yes",
      "hi, yes",
      "hello, yes",
      "hey, yeah",
      "hi, yep",
      "hey, sure",
      "hey, sounds good",
      "hey, that works",
      "hey, works for me",
      "hello, perfect",
      "hi, great",
      "hey, ok",
      "Hey! yes",
      "Hey. yes",
      "Hey? yes",
      "Hey — yes",
      "hey yes",
      "hi! no",
    ]) {
      const want = text.endsWith("no") ? NO_VOTE : YES_VOTE;
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(want);
    }
  });

  test("reads a greeting-headed direct no as the vote on the single open offer", () => {
    for (const text of [
      "hey, no",
      "hi, no",
      "hello, no",
      "hey, nope",
      "hi, nah",
      "hey, decline",
      "hey, pass",
      "hello, keep the original",
      "Hey! no",
      "hey no",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(NO_VOTE);
    }
  });

  test("keeps bare votes working", () => {
    expect(parseNaturalReschedule("yes", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
    expect(parseNaturalReschedule("no", { nowMs: NOW_MS, openRef: REF })).toEqual(NO_VOTE);
    expect(parseNaturalReschedule("sounds good", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
  });

  test("does not read non-votes as votes", () => {
    for (const text of [
      "hey",
      "hi",
      "hello",
      "hey, maybe",
      "hey, yes if it rains",
      "hey, yes and no",
      "hey, yes but not Friday",
      "heyday, yes",
      "high, yes",
      "hey, can we move it to Friday",
      "hey, thanks, yes",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toBeUndefined();
    }
  });
});
