import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (payload: Record<string, unknown>) => ({ type: "send_deferred", at: 0, payload }) as never;

describe("event times outside the Date range", () => {
  test("a finite but unformattable until reads as later, not a RangeError", () => {
    expect(describeEvent(row({ kind: "probe", until: 1e20 })).text).toContain("until later");
    expect(describeEvent(row({ kind: "probe", until: -1e20 })).text).toContain("until later");
    expect(describeEvent(row({ kind: "probe", until: Number.NaN })).text).toContain("until later");
  });
  test("a real until is still formatted", () => {
    expect(describeEvent(row({ kind: "probe", until: Date.UTC(2026, 0, 2, 15, 0), city: "nyc" })).text).not.toContain("until later");
  });
});
