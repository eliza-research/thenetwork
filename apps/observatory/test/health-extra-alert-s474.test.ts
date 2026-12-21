import { describe, expect, test } from "vitest";
import { healthAlerts } from "../src/health.ts";

const base = { now: 0, reviewOpen: [], reviewExpired: 0, deferred: null, refusals: {}, guardBlocked: 0, expectEngine: false, matchingEnabled: false, start: 0, invariants: null, canaryLeaks: null, minorContacts: null } as never;

describe("healthAlerts source-added alerts", () => {
  test("a malformed extra alert is not stated and does not break the level sort", () => {
    const out = healthAlerts({ ...(base as object), extra: [
      { level: "urgent", key: "x", count: 1, text: "bad level" },
      { level: "bad", key: "y", count: Number.NaN, text: "nan count" },
      { level: "warn", key: "z", count: -2, text: "negative count" },
      { level: "toString", key: "proto", count: 1, text: "inherited level" },
      { level: "constructor", key: "ctor", count: 1, text: "inherited level" },
      { level: "info", key: "ok", count: 3, text: "fine" },
    ] } as never);
    expect(out.map(a => a.key)).toEqual(["ok"]);
  });
});
