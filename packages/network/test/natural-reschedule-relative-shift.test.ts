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

  it("reads word-form hours and quarter-hours instead of dropping or misreading them", () => {
    const shift = (text: string) =>
      parseNaturalReschedule(text, { nowMs: NOW_MS, tz: TZ, originalAt: ORIGINAL_AT });
    expect(shift("reschedule two hours later")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR,
    });
    expect(shift("reschedule two and a half hours later")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 150 * MINUTE,
    });
    expect(shift("reschedule one and a half hours later")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 90 * MINUTE,
    });
    expect(shift("reschedule a quarter of an hour later")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 15 * MINUTE,
    });
    expect(shift("reschedule an hour and a quarter later")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 75 * MINUTE,
    });
    expect(shift("reschedule two hours and a quarter later")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 135 * MINUTE,
    });
    expect(shift("reschedule an hour and fifteen minutes later")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 75 * MINUTE,
    });
    expect(shift("can we push it back two hours")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT + 2 * HOUR,
    });
    expect(shift("move it up two hours")).toEqual({
      kind: "request", originalAt: ORIGINAL_AT, proposedAt: ORIGINAL_AT - 2 * HOUR,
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
});
