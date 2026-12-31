import { describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { AgeVelocityMonitor } from "../src/age-assurance.ts";

describe("AgeVelocityMonitor birth-date padding", () => {
  test("the same birth date with padding is not a conflict", () => {
    const monitor = new AgeVelocityMonitor(new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)));
    const first = monitor.recordAndEvaluate({
      identityKey: "line-1", accountId: "acct-1", app: "friendship", birthDate: "2008-03-01",
    });
    expect(first.ageConflict).toBe(false);
    const second = monitor.recordAndEvaluate({
      identityKey: "line-1", accountId: "acct-1", app: "friendship", birthDate: " 2008-03-01 ",
    });
    expect(second.ageConflict).toBe(false);
    expect(second.reasons).toEqual([]);
    expect(second.escalateToHeldForStaff).toBe(false);
  });

  test("a genuinely different birth date still conflicts", () => {
    const monitor = new AgeVelocityMonitor(new SimClock(Date.UTC(2026, 10, 1, 14, 0, 0)));
    monitor.recordAndEvaluate({
      identityKey: "line-2", accountId: "acct-1", app: "friendship", birthDate: "2008-03-01",
    });
    const second = monitor.recordAndEvaluate({
      identityKey: "line-2", accountId: "acct-1", app: "friendship", birthDate: " 2009-03-01 ",
    });
    expect(second.ageConflict).toBe(true);
    expect(second.reasons).toContain("conflicting_birth_date_across_submissions");
  });
});
