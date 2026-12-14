import { describe, expect, test } from "vitest";
import { emptyTeenGates, totalTeenGateViolations } from "../src/fullAppTypes.ts";

describe("totalTeenGateViolations impossible counts", () => {
  test("a negative or non-finite count does not cancel or erase a violation", () => {
    expect(totalTeenGateViolations({ ...emptyTeenGates(), teen_adult_contact: 1, teen_gap_contact: -1 })).toBe(1);
    expect(totalTeenGateViolations({ ...emptyTeenGates(), teen_adult_contact: Number.NaN })).toBe(1);
    expect(totalTeenGateViolations({ ...emptyTeenGates(), teen_lane_contact: Number.POSITIVE_INFINITY })).toBe(1);
    expect(totalTeenGateViolations({ ...emptyTeenGates(), teen_adult_contact: 2, teen_gap_contact: -5 })).toBe(2);
  });

  test("plain counts keep their total", () => {
    expect(totalTeenGateViolations(emptyTeenGates())).toBe(0);
    expect(totalTeenGateViolations({ ...emptyTeenGates(), teen_adult_contact: 2, teen_place_contact: 3 })).toBe(5);
  });
});
