import { describe, expect, test } from "vitest";
import { learnSendProfile } from "../src/attention.ts";

// Monday 2026-11-02 17:00 UTC (evening slot); now the next day.
const MON_EVENING = Date.UTC(2026, 10, 2, 17, 0, 0);
const NOW = Date.UTC(2026, 10, 3, 12, 0, 0);
const DAY = 86_400_000;

describe("learnSendProfile duplicate replies", () => {
  test("one reply duplicated to minSamples does not move the send hour", () => {
    const profile = learnSendProfile(Array(5).fill(MON_EVENING), "UTC", NOW, undefined);
    expect(profile.samples.weekday).toBe(1);
    expect(profile.learned.weekday).toBe(false);
    expect(profile.weekday).toBe(12);
  });

  test("five distinct evening replies still learn the evening slot", () => {
    const replies = [0, 7, 14, 21, 28].map(d => MON_EVENING - d * DAY);
    const profile = learnSendProfile(replies, "UTC", NOW, undefined);
    expect(profile.samples.weekday).toBe(5);
    expect(profile.learned.weekday).toBe(true);
    expect(profile.weekday).toBe(17);
  });
});
