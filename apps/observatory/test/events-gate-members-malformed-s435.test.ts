import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "gate_reason", at: 0, payload }) as never;
describe("gate-reason members in event lines", () => {
  test("malformed or blank members are not stated as objects or empty names", () => {
    expect(describeEvent(row({ reason: "quiet_hours", members: [{}, "  ", 7] })).text).toBe("Engine proposal not started: quiet hours");
    expect(describeEvent(row({ reason: "quiet_hours", members: ["m1", {}, ""] })).text).toBe("Engine proposal for m1 not started: quiet hours");
  });
  test("well-formed members still render", () => {
    expect(describeEvent(row({ reason: "quiet_hours", members: ["m1", "m2"] })).text).toBe("Engine proposal for m1 + m2 not started: quiet hours");
  });
});
