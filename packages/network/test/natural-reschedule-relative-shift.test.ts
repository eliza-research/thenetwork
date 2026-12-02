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

  it("reads 3-digit minute shifts and a quarter hour", () => {
    expect(
      parseNaturalReschedule("move it back 100 minutes", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 100 * MINUTE,
    });
    expect(
      parseNaturalReschedule("move it 100 minutes later", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 100 * MINUTE,
    });
    expect(
      parseNaturalReschedule("can we push it back by 100 minutes?", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 100 * MINUTE,
    });
    expect(
      parseNaturalReschedule("move it back 120 minutes", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 120 * MINUTE,
    });
    expect(
      parseNaturalReschedule("move it back an hour and 100 minutes", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 160 * MINUTE,
    });
    expect(
      parseNaturalReschedule("move it back a quarter hour", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 15 * MINUTE,
    });
    expect(
      parseNaturalReschedule("move it a quarter hour later", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 15 * MINUTE,
    });
    expect(
      parseNaturalReschedule("can we push it back a quarter of an hour?", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT + 15 * MINUTE,
    });
    expect(
      parseNaturalReschedule("move it a quarter hour earlier", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toEqual({
      kind: "request",
      originalAt: ORIGINAL_AT,
      proposedAt: ORIGINAL_AT - 15 * MINUTE,
    });
    expect(
      parseNaturalReschedule("move it back a quarter hour and 15 minutes", {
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
      parseNaturalReschedule("move it back 1000 minutes", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toBeUndefined();
    expect(
      parseNaturalReschedule("move it back 100 hours", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toBeUndefined();
    expect(
      parseNaturalReschedule("move it to the French Quarter", {
        nowMs: NOW_MS,
        tz: TZ,
        originalAt: ORIGINAL_AT,
      }),
    ).toBeUndefined();
  });
});
