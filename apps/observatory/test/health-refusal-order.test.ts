import { describe, expect, test } from "vitest";
import { healthAlerts, type AlertInput } from "../src/health.ts";

const input = (refusals: Record<string, number>): AlertInput => ({
  now: 0,
  reviewOpen: [],
  reviewExpired: 0,
  deferred: null,
  refusals,
  guardBlocked: 0,
  expectEngine: false,
  matchingEnabled: false,
  start: 0,
  invariants: null,
  canaryLeaks: null,
  minorContacts: null,
});

describe("healthAlerts refusal order", () => {
  test("equal refusal counts list in reason order, whatever the input order", () => {
    const a = healthAlerts(input({ quiet_hours: 2, opted_out: 2, bad_number: 5 })).map(x => x.key);
    const b = healthAlerts(input({ opted_out: 2, bad_number: 5, quiet_hours: 2 })).map(x => x.key);
    expect(a).toEqual(["send_refused:bad_number", "send_refused:opted_out", "send_refused:quiet_hours"]);
    expect(b).toEqual(a);
  });
});
