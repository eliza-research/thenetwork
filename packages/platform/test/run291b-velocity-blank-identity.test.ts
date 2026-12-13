import { describe, expect, it } from "vitest";
import { AgeVelocityMonitor } from "../src/age-assurance.ts";

describe("AgeVelocityMonitor blank identity", () => {
  it("escalates without merging blank-identity histories", () => {
    const monitor = new AgeVelocityMonitor({ now: () => Date.UTC(2026, 0, 1) });
    const first = monitor.recordAndEvaluate({ identityKey: "", accountId: "a1", app: "friends", birthDate: "2000-01-01" });
    expect(first.escalateToHeldForStaff).toBe(true);
    expect(first.reasons).toContain("missing_identity_key");
    const second = monitor.recordAndEvaluate({ identityKey: "  ", accountId: "a2", app: "friends", birthDate: "2010-01-01" });
    expect(second.reasons).toEqual(["missing_identity_key"]);
  });
});
