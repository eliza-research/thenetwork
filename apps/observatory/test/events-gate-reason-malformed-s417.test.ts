import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "gate_reason", at: 0, actor_id: "m1", payload }) as never;
describe("gate reason in event lines", () => {
  test("a malformed reason reads as unspecified", () => {
    expect(describeEvent(row({ reason: {} })).text).toBe("Engine proposal not started: unspecified reason");
    expect(describeEvent(row({ reason: ["quiet_hours"] })).text).toBe("Engine proposal not started: unspecified reason");
    expect(describeEvent(row({ reason: 7 })).text).toBe("Engine proposal not started: unspecified reason");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Engine proposal not started: unspecified reason");
    expect(describeEvent(row({})).text).toBe("Engine proposal not started: unspecified reason");
  });
  test("a well-formed reason still renders", () => {
    expect(describeEvent(row({ reason: "quiet_hours" })).text).toBe("Engine proposal not started: quiet hours");
  });
});
