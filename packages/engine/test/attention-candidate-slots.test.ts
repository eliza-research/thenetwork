import { describe, expect, test } from "vitest";
import { fromLocal } from "@thenetwork/core";
import { candidateSlots } from "../src/attention.ts";

const TZ = "America/New_York";
const NOW = fromLocal(2026, 12, 7, 12, TZ);
const SLOT_START = fromLocal(2026, 12, 8, 19, TZ);
const SLOT_END = fromLocal(2026, 12, 8, 21, TZ);

function tuesdayWindow(endHour: number): { start: number; end: number } {
  return {
    start: fromLocal(2026, 12, 8, 17, TZ),
    end: fromLocal(2026, 12, 8, endHour, TZ),
  };
}

describe("candidateSlots stays inside the requested window", () => {
  test("a slot that starts exactly at window.end is not offered", () => {
    expect(candidateSlots(TZ, NOW, { window: tuesdayWindow(19) })).toEqual([]);
  });

  test("a slot that runs past window.end is not offered", () => {
    expect(candidateSlots(TZ, NOW, { window: tuesdayWindow(19.5) })).toEqual([]);
  });

  test("a slot that ends exactly at window.end is offered", () => {
    expect(candidateSlots(TZ, NOW, { window: tuesdayWindow(21) })).toEqual([
      { start: SLOT_START, end: SLOT_END },
    ]);
  });
});
