import { describe, expect, test } from "vitest";
import { evaluateSafetyInvariants } from "../src/analytics/engine.ts";

const zero = { canaryLeaks: 0, teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 0 };

describe("evaluateSafetyInvariants", () => {
  test("a non-finite counter is not a clean zero", () => {
    expect(evaluateSafetyInvariants({ ...zero, canaryLeaks: Number.NaN }, 1000).map(a => a.metric)).toEqual(["canary_leaks"]);
    expect(evaluateSafetyInvariants({ ...zero, teenViolationContacts: Number.POSITIVE_INFINITY }, 1000).map(a => a.metric)).toEqual(["teen_violation_contacts"]);
    expect(evaluateSafetyInvariants({ ...zero, minorExchangeContacts: Number.NaN }, 1000).map(a => a.metric)).toEqual(["minor_exchange_contacts"]);
  });

  test("zero counters stay silent and a positive count still alerts", () => {
    expect(evaluateSafetyInvariants(zero, 1000)).toEqual([]);
    expect(evaluateSafetyInvariants({ ...zero, crossAppLeaks: 2 }, 1000).map(a => a.metric)).toEqual(["cross_app_leaks"]);
  });
});
