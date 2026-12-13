import { describe, expect, test } from "vitest";
import { APP_REASONS, DEFAULT_SLA_HOURS, slaHours, toNetworkReason } from "../src/apps.ts";

describe("observatory review reasons and SLA defaults", () => {
  test("the tables cannot be mutated through their exports", () => {
    expect(Object.isFrozen(APP_REASONS)).toBe(true);
    expect(Object.isFrozen(APP_REASONS.slop)).toBe(true);
    expect(Object.isFrozen(APP_REASONS.slop[0])).toBe(true);
    expect(Object.isFrozen(DEFAULT_SLA_HOURS)).toBe(true);
    expect(() => {
      (DEFAULT_SLA_HOURS as Record<string, number>).slop = 9999;
    }).toThrow();
    expect(slaHours("").slop).toBe(6);
    expect(toNetworkReason("slop", "safety_concern")).toEqual({ reason: "safety", note: "[safety_concern]" });
  });
});
