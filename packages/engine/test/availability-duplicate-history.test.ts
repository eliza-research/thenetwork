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
});
