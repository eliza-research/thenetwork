import { describe, expect, test } from "vitest";
import { teenSlotAllowed } from "../src/apps/friends/world.ts";

describe("teenSlotAllowed unknown slot", () => {
  test("a slot index outside the slot list is refused", () => {
    expect(teenSlotAllowed(999, 60)).toBe(false);
    expect(teenSlotAllowed(-1, 60)).toBe(false);
    expect(teenSlotAllowed(1.5, 60)).toBe(false);
    expect(teenSlotAllowed(Number.NaN, 60)).toBe(false);
  });

  test("known slots keep their reading", () => {
    expect(teenSlotAllowed(5, 60)).toBe(true);
    expect(teenSlotAllowed(8, 120)).toBe(true);
    expect(teenSlotAllowed(0, 60)).toBe(false);
    expect(teenSlotAllowed(10, 60)).toBe(false);
  });
});
