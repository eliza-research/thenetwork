// candidateSlots stays inside the caller's window.
import { fromLocal } from "@thenetwork/core";
import { describe, expect, test } from "vitest";
import { candidateSlots } from "../src/attention.ts";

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
