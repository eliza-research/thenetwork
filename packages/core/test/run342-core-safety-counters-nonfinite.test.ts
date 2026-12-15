import { describe, expect, test } from "vitest";
import { evaluateSafetyInvariants } from "../src/analytics/engine.ts";

describe("core-safety-counters-nonfinite", () => {
  test("core-safety-counters-nonfinite", () => {
    { const zero = { canaryLeaks: 0, teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 0 }; const alerts = evaluateSafetyInvariants({ ...zero, canaryLeaks: Number.NaN }, 1); expect(alerts.map((a) => a.metric)).toEqual(["canary_leaks"]); }
    { const zero = { canaryLeaks: 0, teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 0 }; expect(evaluateSafetyInvariants(zero, 1)).toEqual([]); }
    { const alerts = evaluateSafetyInvariants({ teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 0 } as never, 1); expect(alerts.map((a) => a.metric)).toEqual(["canary_leaks"]); }
    { const alerts = evaluateSafetyInvariants({ canaryLeaks: undefined, teenViolationContacts: 0, crossAppLeaks: 0, unverifiedAdultPayouts: 0 } as never, 1); expect(alerts.map((a) => a.metric)).toEqual(["canary_leaks"]); }
  });
});
