import { expect, test } from "vitest";
import { healthAlerts, type AlertInput } from "../src/health.ts";

const base: AlertInput = {
  now: 1_000_000, reviewOpen: [], reviewExpired: 0, deferred: null, refusals: {},
  guardBlocked: 0, expectEngine: false, matchingEnabled: false, start: 0,
  invariants: null, canaryLeaks: null, minorContacts: null,
};

test("the same source alert handed in twice is listed once", () => {
  const alert = { level: "warn", key: "send_backlog", count: 3, text: "3 send(s) waiting" } as const;
  const out = healthAlerts({ ...base, extra: [alert, { ...alert }] });
  expect(out.filter(a => a.key === "send_backlog")).toHaveLength(1);
});
