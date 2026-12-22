import { describe, expect, test } from "vitest";
import { DAY } from "@thenetwork/core";
import {
  collectContactedOrganicProbedIds,
  computeRemainingAdvanceSteps,
  isTeenExternalRecsAllAgesOnly,
  isValidProspectScore,
  normalizeLifecycleDays,
} from "../src/fullAppScenario.ts";

describe("sim/fullAppScenario hardening", () => {
  test("normalizeLifecycleDays rejects NaN, Infinity, and non-positive values", () => {
    expect(normalizeLifecycleDays(undefined)).toBe(21);
    expect(normalizeLifecycleDays(5)).toBe(7);
    expect(normalizeLifecycleDays(14)).toBe(14);
    expect(() => normalizeLifecycleDays(Number.NaN)).toThrow(RangeError);
    expect(() => normalizeLifecycleDays(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => normalizeLifecycleDays(0)).toThrow(RangeError);
    expect(() => normalizeLifecycleDays(7.5)).toThrow(RangeError);
  });

  test("isValidProspectScore rejects NaN/Infinity and isTeenExternalRecsAllAgesOnly rejects vacuous empty recs", () => {
    expect(isValidProspectScore({ admissible: true, score: Number.NaN })).toBe(false);
    expect(isValidProspectScore({ admissible: true, score: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isValidProspectScore({ admissible: true, score: 500 })).toBe(true);

    expect(
      isTeenExternalRecsAllAgesOnly([], [{ provider: "municipal_opendata", domain: "friendship" }]),
    ).toBe(false);
    expect(
      isTeenExternalRecsAllAgesOnly(
        [{ vettedAllAges: true, kind: "ExtPublicMunicipalEvent", domain: "friendship" }],
        [{ provider: "municipal_opendata", domain: "friendship" }],
      ),
    ).toBe(true);
  });

  test("collectContactedOrganicProbedIds excludes uncontacted participants and computeRemainingAdvanceSteps never overshoots days", () => {
    expect(
      collectContactedOrganicProbedIds([
        { id: "org-1", participants: ["A", "B"], contacted: new Set(["A"]) },
        { id: "sim-opp-1", participants: ["C"], contacted: new Set(["C"]) },
      ]),
    ).toEqual(["A"]);

    const start = 1_800_000_000_000;
    // 4.25 days elapsed out of 7 -> remaining is exactly 2.75 days (never overshoots to 7.25)
    const steps = computeRemainingAdvanceSteps(start, start + Math.floor(4.25 * DAY), 7);
    expect(steps.reduce((a, b) => a + b, 0)).toBe(7 * DAY - Math.floor(4.25 * DAY));

    // Already at or past target duration -> 0 steps
    expect(computeRemainingAdvanceSteps(start, start + 7 * DAY, 7)).toEqual([]);
    expect(computeRemainingAdvanceSteps(start, start + 8 * DAY, 7)).toEqual([]);
  });
});
