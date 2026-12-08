import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking":
// "An answer identifies the member's own exact offer in a direct turn. ... Each participant,
// including the requester, must explicitly accept the proposed time."
const REF = "abcdefghijklmnop";
const NOW_MS = Date.parse("2026-12-10T12:00:00Z");
const YES_VOTE = { kind: "vote", accepted: true, ref: REF } as const;
const NO_VOTE = { kind: "vote", accepted: false, ref: REF } as const;

describe("reschedule offer vote with a ty or many-thanks tail", () => {
  test("reads a direct yes or no with that tail as the vote on the single open offer", () => {
    for (const text of [
      "yes ty",
      "yes, ty",
      "YES, TY!",
      "yeah ty",
      "sure, ty",
      "sounds good, ty",
      "that works many thanks",
      "yes many thanks",
      "yes, many thanks",
      "yes many thank you",
      "yes many thx",
      "yes many thanks so much",
      "perfect, many thanks.",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(YES_VOTE);
    }
    for (const text of [
      "no ty",
      "no, ty",
      "nope, ty",
      "decline ty",
      "pass, many thanks",
      "no many thanks",
      "no, many thanks",
      "can't make it, many thanks",
      "keep the original, many thanks",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(NO_VOTE);
    }
  });

  test("keeps the bare vote readable", () => {
    expect(parseNaturalReschedule("yes", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
    expect(parseNaturalReschedule("no", { nowMs: NOW_MS, openRef: REF })).toEqual(NO_VOTE);
  });

  test("keeps quoted, conditional, and question forms unread as votes", () => {
    for (const text of [
      "yes ty tomorrow",
      "yes many thanks if it rains",
      "she said yes ty",
      "yes ty?",
      "no many thanks?",
      "ty yes",
      "many thanks",
      "ty",
      "yes no ty",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toBeUndefined();
    }
  });

  test("reads no vote without an open offer", () => {
    expect(parseNaturalReschedule("yes ty", { nowMs: NOW_MS })).toBeUndefined();
    expect(parseNaturalReschedule("no many thanks", { nowMs: NOW_MS })).toBeUndefined();
  });
});
