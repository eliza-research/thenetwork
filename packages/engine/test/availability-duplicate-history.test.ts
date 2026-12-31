import { describe, expect, test } from "vitest";
import { availabilityProb } from "../src/attention.ts";

const now = Date.UTC(2026, 11, 14, 12); // Monday
const slot = { start: Date.UTC(2026, 11, 14, 19), end: Date.UTC(2026, 11, 14, 21) };
const entry = { at: Date.UTC(2026, 11, 7, 19), outcome: "accepted" } as const;
const ev = (history: unknown) => ({ memberId: "m1", tz: "UTC", history }) as never;

describe("availabilityProb duplicate history", () => {
  test("a duplicated entry weighs the same as one entry", () => {
    const single = availabilityProb(ev([entry]), slot, now);
    const duplicated = availabilityProb(ev([entry, entry, entry]), slot, now);
    expect(single).toBeGreaterThan(0);
    expect(duplicated).toBe(single);
  });

  test("a slot that runs into quiet hours is not available", () => {
    const evidence = { memberId: "m1", tz: "UTC", quietHours: [19, 7] } as never;
    const intoQuiet = { start: Date.UTC(2026, 11, 14, 18), end: Date.UTC(2026, 11, 14, 20) };
    const beforeQuiet = { start: Date.UTC(2026, 11, 14, 17), end: Date.UTC(2026, 11, 14, 19) };
    expect(availabilityProb(evidence, intoQuiet, now)).toBe(0);
    expect(availabilityProb(evidence, beforeQuiet, now)).toBeGreaterThan(0);
  });
});
