import { describe, expect, test } from "vitest";
import { learnSendProfile } from "../src/attention.ts";

describe("eng-learn-send-nan-reply", () => {
  test("eng-learn-send-nan-reply", () => {
    const now = Date.UTC(2026, 0, 5, 17);
    const profile = learnSendProfile([Number.NaN, now], "America/New_York", now, undefined);
    expect(profile.samples.weekday + profile.samples.weekend).toBe(1);
    expect(learnSendProfile([], "America/New_York", now, undefined).samples).toEqual({ weekday: 0, weekend: 0 });
    const padded = learnSendProfile([now, 0, 0, 0, 0], "America/New_York", now, undefined);
    expect(padded.samples.weekday + padded.samples.weekend).toBe(1);
  });
});
