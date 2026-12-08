import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking":
// "An answer identifies the member's own exact offer in a direct turn. ... Each participant,
// including the requester, must explicitly accept the proposed time."
const REF = "abcdefghijklmnop";
const NOW_MS = Date.parse("2026-12-10T12:00:00Z");
const YES_VOTE = { kind: "vote", accepted: true, ref: REF } as const;
const NO_VOTE = { kind: "vote", accepted: false, ref: REF } as const;

describe("reschedule offer vote with an oops head", () => {
  test("reads an oops-headed direct yes as the vote on the single open offer", () => {
    for (const text of [
      "oops, yes",
      "oops, sounds good",
      "oops, that works",
      "oops, yeah",
      "oops, yep",
      "oops, sure",
      "oops, works for me",
      "oops, perfect",
      "oops, great",
      "oops, ok",
      "Oops, yes",
      "oops! yes",
      "oops. yes",
      "oops? yes",
      "oops — yes",
      "oops yes",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(YES_VOTE);
    }
  });

  test("reads an oops-headed direct no as the vote on the single open offer", () => {
    for (const text of [
      "oops, no",
      "oops, nope",
      "oops, nah",
      "oops, can't make it",
      "oops, decline",
      "oops, pass",
      "oops, keep the original",
      "oops, doesn't work",
      "Oops! no",
      "oops no",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(NO_VOTE);
    }
  });

  test("keeps bare votes working", () => {
    expect(parseNaturalReschedule("yes", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
    expect(parseNaturalReschedule("no", { nowMs: NOW_MS, openRef: REF })).toEqual(NO_VOTE);
    expect(parseNaturalReschedule("sounds good", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
    expect(parseNaturalReschedule("that works", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
  });

  test("does not read non-votes as votes", () => {
    for (const text of [
      "oops",
      "oops, maybe",
      "oops, yes if it rains",
      "oops, yes and no",
      "oops, yes but not Friday",
      "oopsday, yes",
      "oops, can we move it to Friday",
      "oops, sorry, yes",
      "oops, thanks, yes",
      "she said oops, yes",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toBeUndefined();
    }
  });
});
