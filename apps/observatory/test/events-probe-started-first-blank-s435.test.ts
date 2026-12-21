import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "probe_started", at: 0, payload }) as never;
describe("probe-started first member in event lines", () => {
  test("a blank first member is not stated as an empty name", () => {
    expect(describeEvent(row({ origin: "weekly_check", first: "  " })).text).toBe("Availability check started (weekly check); no names yet");
    expect(describeEvent(row({ origin: "weekly_check", first: {} })).text).toBe("Availability check started (weekly check); no names yet");
  });
  test("a well-formed first member still renders", () => {
    expect(describeEvent(row({ origin: "weekly_check", first: "m1" })).text).toBe("Availability check started (weekly check): m1 first, one at a time; no names yet");
  });
});
