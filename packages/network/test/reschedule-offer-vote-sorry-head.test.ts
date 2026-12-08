import { describe, expect, test } from "vitest";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

// spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking":
// "An answer identifies the member's own exact offer in a direct turn. ... Each participant,
// including the requester, must explicitly accept the proposed time."
const REF = "abcdefghijklmnop";
const NOW_MS = Date.parse("2026-12-10T12:00:00Z");
const ORIGINAL_AT = Date.parse("2026-12-12T19:00:00Z");
const OPTS = { nowMs: NOW_MS, tz: "America/New_York", originalAt: ORIGINAL_AT, openRef: REF };
const YES_VOTE = { kind: "vote", accepted: true, ref: REF } as const;
const NO_VOTE = { kind: "vote", accepted: false, ref: REF } as const;

describe("reschedule offer vote with a sorry head", () => {
  test("reads a sorry-headed direct yes as the vote on the single open offer", () => {
    for (const text of [
      "sorry, yes",
      "sorry, yes!",
      "sorry yes",
      "Sorry, yes",
      "sorry, yeah",
      "sorry, yep",
      "sorry, sure",
      "sorry, sounds good",
      "sorry, that works",
      "sorry, works for me",
      "sorry, perfect",
      "sorry, ok",
    ]) {
      expect(parseNaturalReschedule(text, OPTS), text).toEqual(YES_VOTE);
    }
  });

  test("reads a sorry-headed direct no as the vote on the single open offer", () => {
    for (const text of [
      "sorry, no",
      "sorry, nope",
      "sorry, nah",
      "sorry, can't make it",
      "sorry, cannot",
      "sorry, doesn't work",
      "sorry, won't work",
      "sorry, keep the original",
      "sorry, decline",
      "sorry, pass",
    ]) {
      expect(parseNaturalReschedule(text, OPTS), text).toEqual(NO_VOTE);
    }
  });

  test("reads a trailing-sorry direct yes/no as the vote on the single open offer", () => {
    for (const text of [
      "yes, sorry",
      "yes, sorry.",
      "no, sorry",
      "can't make it, sorry",
      "sorry, yes, sorry",
      "sorry, no, sorry",
    ]) {
      expect(parseNaturalReschedule(text, OPTS), text).toEqual(
        text.includes("yes") ? YES_VOTE : NO_VOTE,
      );
    }
  });

  test("keeps bare yes/no votes working", () => {
    for (const text of ["yes", "no", "sounds good", "can't make it"]) {
      expect(parseNaturalReschedule(text, OPTS), text).toMatchObject({ kind: "vote" });
    }
  });

  test("does not read a sorry-headed non-vote as a vote", () => {
    for (const text of [
      "sorry",
      "sorry, maybe",
      "sorry, yes if it rains",
      "sorry, yes, but only Friday",
      "sorryday, yes",
      "sorry, thanks, yes",
      "she said sorry, yes",
      "yes, sorry if it rains",
      "yes, sorry, but only Friday",
    ]) {
      expect(parseNaturalReschedule(text, OPTS), text).toBeUndefined();
    }
    const request = parseNaturalReschedule("sorry, can we move it to Friday", OPTS);
    expect(request?.kind).not.toBe("vote");
  });
});
