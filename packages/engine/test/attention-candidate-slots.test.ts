// candidateSlots stays inside the caller's window; availabilityProb is 0 for any
// slot that touches the member's quiet hours, not only slots starting inside them.
import { fromLocal } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { availabilityProb, candidateSlots } from "../src/attention.ts";

const TZ = "America/New_York";
const NOW = Date.UTC(2026, 11, 7, 17, 0);
const slotTue19 = { start: fromLocal(2026, 12, 8, 19, TZ), end: fromLocal(2026, 12, 8, 21, TZ) };

describe("candidateSlots window", () => {
  test("does not offer a slot that starts exactly at window.end", () => {
    const window = { start: fromLocal(2026, 12, 8, 17, TZ), end: fromLocal(2026, 12, 8, 19, TZ) };
    expect(candidateSlots(TZ, NOW, { window })).toEqual([]);
  });

  test("does not offer a slot that overruns window.end", () => {
    const window = { start: fromLocal(2026, 12, 8, 17, TZ), end: fromLocal(2026, 12, 8, 19.5, TZ) };
    expect(candidateSlots(TZ, NOW, { window })).toEqual([]);
  });

  test("still offers a slot fully inside the window", () => {
    const window = { start: fromLocal(2026, 12, 8, 17, TZ), end: fromLocal(2026, 12, 8, 21, TZ) };
    expect(candidateSlots(TZ, NOW, { window })).toEqual([slotTue19]);
  });
});

describe("availabilityProb quiet hours", () => {
  // Thursday 2026-01-08 in New York; quiet hours 20:00-08:00.
  const ev = { memberId: "m1", tz: TZ, quietHours: [20, 8] as [number, number] };
  const at = (startHour: number, endHour: number) => ({
    start: fromLocal(2026, 1, 8, startHour, TZ),
    end: fromLocal(2026, 1, 8, endHour, TZ),
  });
  const prob = (startHour: number, endHour: number) => availabilityProb(ev, at(startHour, endHour), Date.UTC(2026, 0, 1));

  test("a slot crossing into quiet hours is 0, not just one starting inside them", () => {
    expect(prob(19, 21)).toBe(0);
    expect(prob(20, 22)).toBe(0);
    expect(prob(7, 9)).toBe(0); // crosses the 08:00 quiet end
  });

  test("slots that only touch a quiet boundary stay available", () => {
    expect(prob(18, 20)).toBeGreaterThan(0); // ends exactly at quiet start
    expect(prob(8, 10)).toBeGreaterThan(0); // starts exactly at quiet end
  });

  test("a non-wrapping quiet window is honored across its start", () => {
    const lunch = { memberId: "m1", tz: TZ, quietHours: [13, 14] as [number, number] };
    expect(availabilityProb(lunch, at(12, 14), Date.UTC(2026, 0, 1))).toBe(0);
    expect(availabilityProb(lunch, at(12, 13), Date.UTC(2026, 0, 1))).toBeGreaterThan(0);
  });
});
