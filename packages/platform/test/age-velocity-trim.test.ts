import { describe, expect, test } from "vitest";
import { AgeVelocityMonitor } from "../src/age-assurance.ts";
describe("AgeVelocityMonitor trimming", () => {
  test("the same DOB and account with padding is not a conflict", () => {
    const now = Date.UTC(2026, 11, 13);
    const monitor = new AgeVelocityMonitor({ now: () => now } as never);
    const first = monitor.recordAndEvaluate({
      identityKey: "line1", accountId: "acc1", app: "ntwrk", birthDate: "2000-01-01", atMs: now,
    });
    expect(first.ageConflict).toBe(false);
    const padded = monitor.recordAndEvaluate({
      identityKey: "line1", accountId: " acc1 ", app: "ntwrk", birthDate: " 2000-01-01 ", atMs: now + 1000,
    });
    expect(padded.ageConflict).toBe(false);
    expect(padded.reasons).toEqual([]);
    const conflict = monitor.recordAndEvaluate({
      identityKey: "line1", accountId: "acc1", app: "ntwrk", birthDate: "2001-01-01", atMs: now + 2000,
    });
    expect(conflict.ageConflict).toBe(true);
  });
});
