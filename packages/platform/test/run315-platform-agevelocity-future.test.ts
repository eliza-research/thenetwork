import { describe, expect, test } from "vitest";
import { AgeVelocityMonitor } from "../src/age-assurance.ts";

describe("platform-agevelocity-future", () => {
  test("platform-agevelocity-future", () => {
    const m = new AgeVelocityMonitor({ now: () => 0 } as never);
    m.recordAndEvaluate({ identityKey: "id1", accountId: "a1", app: "friends", birthDate: "2000-01-01", atMs: 10 * 24 * 3_600_000 });
    const d = m.recordAndEvaluate({ identityKey: "id1", accountId: "a2", app: "friends", birthDate: "2001-01-01", atMs: 0 });
    expect(d.reasons).not.toContain("multi_account_dob_probing_velocity");
  });
});
