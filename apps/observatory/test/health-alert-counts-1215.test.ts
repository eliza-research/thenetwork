import { describe, expect, test } from "vitest";
import { healthAlerts } from "../src/health.ts";

const base = { now: 0, start: 0, reviewOpen: [], reviewExpired: 0, deferred: 0, refusals: {}, guardBlocked: 0, expectEngine: false, matchingEnabled: true, invariants: 0, canaryLeaks: 0, minorContacts: 0 };

describe("health alert counts", () => {
  test("negative and fractional counts raise no alert", () => {
    const alerts = healthAlerts({ ...base, reviewExpired: -2, deferred: 2.5, refusals: { a: -1, b: 1.5, c: 3 }, guardBlocked: -1, invariants: -3, canaryLeaks: 1.5, minorContacts: 2 });
    expect(alerts.map(a => [a.key, a.count])).toEqual([["minor_contacts", 2], ["send_refused:c", 3]]);
  });
  test("whole counts still alert", () => {
    const alerts = healthAlerts({ ...base, reviewExpired: 2, deferred: 30, guardBlocked: 1, invariants: 4 });
    expect(alerts.map(a => a.key)).toContain("review_sla_missed");
    expect(alerts.find(a => a.key === "deferred_backlog")?.level).toBe("warn");
    expect(alerts.map(a => a.key)).toContain("invariant_violations");
  });
});
