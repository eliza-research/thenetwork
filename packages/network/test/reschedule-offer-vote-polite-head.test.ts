import { describe, expect, test } from "vitest";
import { parseNaturalReschedule, parseRescheduleCommand } from "../src/rescheduling.ts";

// spec/meetingReschedule.md, "Only independent answers to the current offer can change the booking":
// "An answer identifies the member's own exact offer in a direct turn. ... Each participant,
// including the requester, must explicitly accept the proposed time."
const REF = "abcdefghijklmnop";
const NOW_MS = Date.parse("2026-12-10T12:00:00Z");
const YES_VOTE = { kind: "vote", accepted: true, ref: REF } as const;
const NO_VOTE = { kind: "vote", accepted: false, ref: REF } as const;

describe("reschedule offer vote with a polite head or tail", () => {
  test("reads a thanks-headed direct yes or no as the vote on the single open offer", () => {
    for (const text of [
      "thanks, yes",
      "thank you, yes",
      "thx, yes",
      "thanks so much, yes",
      "thank you very much, yes",
      "thanks a lot, yes",
      "please, yes",
      "pls, yes",
      "thanks, yeah",
      "thanks, sure",
      "thanks, sounds good",
      "thanks, that works",
      "thanks, works for me",
      "yes, thanks",
      "yes, thank you",
      "Thanks! yes",
      "Thanks. yes",
      "Thanks? yes",
      "Thanks — yes",
      "thanks! yeah",
      "thanks. sounds good",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(YES_VOTE);
    }
    for (const text of [
      "thanks, no",
      "thank you, no",
      "thx, no",
      "thanks so much, no",
      "please, no",
      "thanks, nope",
      "thanks, nah",
      "thanks, decline",
      "thanks, pass",
      "thanks, keep the original",
      "no, thanks",
      "no, thank you",
      // A thanks tail on a no is still a direct decline: the single-offer
      // path (classifyYesNo) already reads "no thanks" as no.
      "thanks, no thanks",
      "no thanks",
      "thanks! no",
      "thanks. no",
      "Thanks — no",
      "thanks! decline",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toEqual(NO_VOTE);
    }
  });

  test("keeps the bare vote readable", () => {
    expect(parseNaturalReschedule("yes", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
    expect(parseNaturalReschedule("no", { nowMs: NOW_MS, openRef: REF })).toEqual(NO_VOTE);
    expect(parseNaturalReschedule("sounds good", { nowMs: NOW_MS, openRef: REF })).toEqual(YES_VOTE);
    expect(parseNaturalReschedule("keep the original", { nowMs: NOW_MS, openRef: REF })).toEqual(NO_VOTE);
  });

  test("keeps quoted, conditional, and counter-proposal forms unread as votes", () => {
    for (const text of [
      "thanks, yes but Friday doesn't work",
      "thanks, yes, move it to Friday",
      "thanks, she said yes",
      "thanks, yes if it rains",
      "thanks, maybe",
      "thanks, yes no",
      "thanks",
      "thanks, yes please",
      "thanks, yes, that works for me",
      "thanks! yes but Friday doesn't work",
    ]) {
      expect(parseNaturalReschedule(text, { nowMs: NOW_MS, openRef: REF }), text).toBeUndefined();
    }
  });

  test("reads no vote without an open offer", () => {
    expect(parseNaturalReschedule("thanks, yes", { nowMs: NOW_MS })).toBeUndefined();
    expect(parseNaturalReschedule("thanks, no", { nowMs: NOW_MS })).toBeUndefined();
  });

  test("the single-offer command path still reads the same thanks-headed votes", () => {
    expect(parseRescheduleCommand("thanks, yes", "America/New_York", { pendingOfferRefs: [REF] })).toEqual(YES_VOTE);
    expect(parseRescheduleCommand("thanks, no", "America/New_York", { pendingOfferRefs: [REF] })).toEqual(NO_VOTE);
  });
});
