import { describe, expect, test } from "vitest";
import { healthAlerts } from "../src/health.ts";

describe("healthAlerts extra", () => {
  test("the same source-added alert listed twice is stated once", () => {
    const a = { level: "warn", key: "svc_down", count: 1, text: "Service down" };
    const out = healthAlerts({ now: 0, reviewOpen: [], reviewExpired: 0, deferred: null, refusals: {}, guardBlocked: 0, expectEngine: false, matchingEnabled: false, start: 0, invariants: null, canaryLeaks: null, minorContacts: null, extra: [a, { ...a }] } as never);
    expect(out.filter(x => x.key === "svc_down")).toHaveLength(1);
  });
  test("distinct alerts whose fields contain the old separator are both stated", () => {
    const a = { level: "warn", key: "service_channel:a|1", count: 2, text: "down" };
    const b = { level: "warn", key: "service_channel:a", count: 1, text: "2|down" };
    const out = healthAlerts({ now: 0, reviewOpen: [], reviewExpired: 0, deferred: null, refusals: {}, guardBlocked: 0, expectEngine: false, matchingEnabled: false, start: 0, invariants: null, canaryLeaks: null, minorContacts: null, extra: [a, b] } as never);
    expect(out.filter(x => x.key.startsWith("service_channel:"))).toHaveLength(2);
  });
});
