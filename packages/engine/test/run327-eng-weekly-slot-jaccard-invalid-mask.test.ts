import { describe, expect, test } from "vitest";
import { weeklySlotJaccardPm } from "../src/packs/friendship/vectors.ts";

describe("eng-weekly-slot-jaccard-invalid-mask", () => {
  test("eng-weekly-slot-jaccard-invalid-mask", () => {
    expect(weeklySlotJaccardPm(-1, 1)).toBe(500); expect(weeklySlotJaccardPm(1.5, 1)).toBe(500); expect(weeklySlotJaccardPm(0x200000, 1)).toBe(500);
    expect(weeklySlotJaccardPm(0b101, 0b101)).toBe(1000); expect(weeklySlotJaccardPm(0b101, 0b010)).toBe(0);
  });
});
