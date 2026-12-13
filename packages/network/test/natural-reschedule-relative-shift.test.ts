import { describe, expect, it } from "vitest";
import { DAY, HOUR, MINUTE } from "@thenetwork/core";
import { parseNaturalReschedule } from "../src/rescheduling.ts";

const NOW_MS = Date.UTC(2026, 9, 5, 16, 0);
const ORIGINAL_AT = Date.UTC(2026, 9, 7, 22, 0);
const TZ = "America/New_York";

describe("parseNaturalReschedule relative duration shifts", () => {
  it("preserves both hours and minutes in compound relative shifts instead of dropping hours", () => {
    expect(
      parseNaturalReschedule("can we move it 1 hour and 30 minutes later?", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 90 * MINUTE,
    });

    expect(
      parseNaturalReschedule("move it 1 hr 15 min earlier", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - 75 * MINUTE,
    });
  });

  it("parses 'push it back <duration>' phrasings where direction precedes the duration", () => {
    expect(
      parseNaturalReschedule("can we push it back 1 hour?", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + HOUR,
    });

    expect(
      parseNaturalReschedule("push it back 30 minutes", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 30 * MINUTE,
    });
  });

  it("reads an hour and a half as ninety minutes, not one hour or nothing", () => {
    expect(parseNaturalReschedule("move it an hour and a half later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 90 * MINUTE });
    expect(parseNaturalReschedule("push it back an hour and a half", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 90 * MINUTE });
    expect(parseNaturalReschedule("move it up an hour and a half", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 90 * MINUTE });
  });

  it("reads a decimal hour as named, not as its last digit in whole hours", () => {
    expect(parseNaturalReschedule("move it 1.5 hours later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 90 * MINUTE });
    expect(parseNaturalReschedule("push it back 1.5 hours", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 90 * MINUTE });
    expect(parseNaturalReschedule("move it 0.5 hours later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
  });

  it("reads half an hour as thirty minutes instead of a full hour", () => {
    expect(
      parseNaturalReschedule("move it half an hour later", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 30 * MINUTE,
    });

    expect(
      parseNaturalReschedule("move it half an hour earlier", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - 30 * MINUTE,
    });

    expect(
      parseNaturalReschedule("push it back half an hour", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 30 * MINUTE,
    });
  });

it("reads 'a half hour' and 'half-hour' as thirty minutes in every shift form", () => {
    expect(parseNaturalReschedule("push it back a half hour", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("delay it by a half hour", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("postpone it by a half hour", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("move it a half-hour later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("move it a half hour earlier", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 30 * MINUTE });
    expect(parseNaturalReschedule("push it back a half-hour", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    // Controls: the suffix form already read the article, and negation still stays silent.
    expect(parseNaturalReschedule("move it a half hour later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("don't push it back a half hour", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
  });

  it("parses 'move it up <duration>' as an earlier shift", () => {
    expect(
      parseNaturalReschedule("move it up an hour", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - HOUR,
    });

    expect(
      parseNaturalReschedule("can we push it up by 30 minutes?", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - 30 * MINUTE,
    });

    expect(
      parseNaturalReschedule("move it up by 1 hour and 30 minutes", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - 90 * MINUTE,
    });
  });
  it("reads spelled-out amounts in relative shifts instead of dropping them", () => {
    expect(parseNaturalReschedule("move it two hours later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(parseNaturalReschedule("move it three hours earlier", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 3 * HOUR });
    expect(parseNaturalReschedule("push it back two hours", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(parseNaturalReschedule("move it up two hours", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 2 * HOUR });
    expect(parseNaturalReschedule("move it thirty minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("move it fifteen minutes earlier", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 15 * MINUTE });
    expect(parseNaturalReschedule("push it back forty-five minutes", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 45 * MINUTE });
    expect(parseNaturalReschedule("move it thirteen minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 13 * MINUTE });
    expect(parseNaturalReschedule("move it nineteen minutes earlier", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 19 * MINUTE });
    expect(parseNaturalReschedule("move it twenty-one minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 21 * MINUTE });
    expect(parseNaturalReschedule("move it twenty one minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 21 * MINUTE });
    expect(parseNaturalReschedule("move it forty-two minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 42 * MINUTE });
    expect(parseNaturalReschedule("move it sixty minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 60 * MINUTE });
    expect(parseNaturalReschedule("push it back twenty-one minutes", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 21 * MINUTE });
    expect(parseNaturalReschedule("move it an hour and forty-two minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 102 * MINUTE });
    expect(parseNaturalReschedule("move it one hundred and five minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    expect(parseNaturalReschedule("move it two hours and thirty minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 150 * MINUTE });
    expect(parseNaturalReschedule("move it an hour and thirty minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 90 * MINUTE });
    expect(parseNaturalReschedule("move it two hours and a half later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 150 * MINUTE });
    expect(parseNaturalReschedule("push it back half an hour and thirty minutes", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 60 * MINUTE });
    // The compound half tail stays unparsed: the eval corpus pins both forms to no request.
    expect(parseNaturalReschedule("Can we move it two and a half hours later?", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    expect(parseNaturalReschedule("Can we move it 1 and a half hours later?", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    expect(parseNaturalReschedule("move it two days later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
  });

  it.each([
    "move it one hundred twenty five minutes later",
    "move it one hundred and twenty-one minutes earlier",
    "move it a hundred and 35 minutes later",
    "move it one hundred and twenty hours and thirteen minutes later",
    "move it 120 hours and thirteen minutes later",
    "push it back an hour and one hundred twenty-five minutes",
    "push it back an hour and thirty",
    "push it back thirty minutes and five",
    "delay it by an hour and fifteen",
    "push it back 2 hours and 30",
    "push it back an hour and a quarter",
    "push it back an hour and thirty, please",
    "push it back an hour and thirty later",
    "push it back one hour and 15 please!",
    "push it back an hour and a quarter please",
    "push it back an hour and quarter",
    "push it back one hour, and 15",
  ])("does not propose a partial duration for %s", text => {
    expect(parseNaturalReschedule(text, { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT })).toBeUndefined();
  });

  it("keeps an unrelated hundred separate from the requested duration", () => {
    expect(parseNaturalReschedule("I have a hundred emails, move it twenty five minutes later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 25 * MINUTE });
  });

  it("keeps a unit-less amount that is not the shift tail separate", () => {
    expect(parseNaturalReschedule("push it back an hour and five people are coming", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + HOUR });
  });

  it("reads delay/postpone by-amount shifts as later shifts", () => {
    expect(parseNaturalReschedule("delay it by 2 hours", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(parseNaturalReschedule("can we delay it by an hour?", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + HOUR });
    expect(parseNaturalReschedule("delay the meeting by 30 minutes", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("delay it by an hour and a half", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 90 * MINUTE });
    expect(parseNaturalReschedule("delay it by half an hour", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("postpone it by 2 hours", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(parseNaturalReschedule("postpone the meeting by 30 minutes", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
    expect(parseNaturalReschedule("can we postpone it by an hour?", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + HOUR });
    expect(parseNaturalReschedule("delay it by 2 hours later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    expect(parseNaturalReschedule("delay it 2 hours later", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR });
    // Negated, bare, and arrival forms stay silent.
    expect(parseNaturalReschedule("don't delay it by an hour", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    expect(parseNaturalReschedule("do not postpone it by 2 hours", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    expect(parseNaturalReschedule("delay it by 2", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    expect(parseNaturalReschedule("delay the meeting", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    expect(parseNaturalReschedule("Running 10 minutes late, almost there", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toBeUndefined();
    // The same cue lets delay/postpone name a target day.
    expect(parseNaturalReschedule("delay it to Friday", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * DAY });
    expect(parseNaturalReschedule("postpone it to tomorrow", { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT }))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - DAY }); // "tomorrow" anchors at now (Mon), not at the original (Wed)
  });

  it("reads a quarter of an hour as fifteen minutes, not a whole hour", () => {
    const at = (text: string) => parseNaturalReschedule(text, { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT });
    expect(at("move it a quarter of an hour later"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 15 * MINUTE });
    expect(at("move it a quarter of an hour earlier"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 15 * MINUTE });
    expect(at("move it three quarters of an hour later"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 45 * MINUTE });
    expect(at("push it back a quarter of an hour"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 15 * MINUTE });
    expect(at("delay it by a quarter of an hour"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 15 * MINUTE });
    // Controls: the whole-hour and half-hour forms keep their amounts.
    expect(at("move it an hour later"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + HOUR });
    expect(at("move it half an hour later"))
      .toEqual({ kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 30 * MINUTE });
  });
});
