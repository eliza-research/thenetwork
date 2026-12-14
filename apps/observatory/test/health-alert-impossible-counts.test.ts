import { describe, expect, test } from "vitest";
import { healthAlerts, type AlertInput } from "../src/health.ts";

const base: AlertInput = {
  now: 1_000_000, reviewOpen: [], reviewExpired: 0, deferred: 0, refusals: {}, guardBlocked: 0,
  expectEngine: false, matchingEnabled: true, start: 0, invariants: 0, canaryLeaks: 0, minorContacts: 0,
};
const keys = (x: AlertInput) => healthAlerts(x).map((a) => a.key);

describe("healthAlerts impossible counts", () => {
  test("non-finite and negative safety counts raise their alerts", () => {
    expect(keys({ ...base, invariants: Number.NaN })).toContain("invariant_violations");
    expect(keys({ ...base, canaryLeaks: Number.POSITIVE_INFINITY })).toContain("canary_leaks");
    expect(keys({ ...base, minorContacts: -2 })).toContain("minor_contacts");
    expect(keys({ ...base, reviewExpired: Number.NaN })).toContain("review_sla_missed");
    expect(keys({ ...base, guardBlocked: 1.5 })).toContain("guard_blocked");
    expect(keys({ ...base, deferred: Number.NaN })).toContain("deferred_backlog");
    expect(keys({ ...base, refusals: { opted_out: Number.NaN } })).toContain("send_refused:opted_out");
  });

  test("zero and plain counts keep their reading", () => {
    expect(keys(base)).toEqual([]);
    const alerts = healthAlerts({ ...base, invariants: 3, deferred: 30, refusals: { opted_out: 2 } });
    expect(alerts.find((a) => a.key === "invariant_violations")?.count).toBe(3);
    expect(alerts.find((a) => a.key === "deferred_backlog")?.level).toBe("warn");
    expect(alerts.find((a) => a.key === "send_refused:opted_out")?.count).toBe(2);
    expect(keys({ ...base, invariants: null, deferred: null })).toEqual([]);
  });
});
