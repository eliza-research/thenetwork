import { describe, expect, it } from "vitest";
import { HOUR, MINUTE } from "@thenetwork/core";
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

  it("reads a directionless 'by <duration>' shift as a later shift", () => {
    expect(
      parseNaturalReschedule("move it by 2 hours", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 2 * HOUR,
    });

    expect(
      parseNaturalReschedule("can we move it by 2 hours?", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 2 * HOUR,
    });

    expect(
      parseNaturalReschedule("push it by 2 hours", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 2 * HOUR,
    });

    expect(
      parseNaturalReschedule("shift it by an hour", {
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
      parseNaturalReschedule("move it by one hour", {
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
      parseNaturalReschedule("move it by half an hour", {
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
      parseNaturalReschedule("move it by an hour and a half", {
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
      parseNaturalReschedule("move the meeting by 2 hours", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 2 * HOUR,
    });

    expect(
      parseNaturalReschedule("move it by 1 hour and 30 minutes", {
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
      parseNaturalReschedule("bump it by 45 minutes", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 45 * MINUTE,
    });

    // A trailing direction word still wins: the amount+direction form is read first.
    expect(
      parseNaturalReschedule("move it by 2 hours earlier", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - 2 * HOUR,
    });

    expect(
      parseNaturalReschedule("move it by 30 minutes earlier", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - 30 * MINUTE,
    });

    // Negated by-shifts stay silent, and a bare amount without a unit is not a shift.
    expect(
      parseNaturalReschedule("don't move it by 2 hours, I'm fine", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toBeUndefined();

    expect(
      parseNaturalReschedule("I don't want to move it by 2 hours", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toBeUndefined();

    expect(
      parseNaturalReschedule("move it by 2", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toBeUndefined();
  });
});
