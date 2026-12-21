import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "booked_cancelled", at: 0, payload }) as never;
describe("booked-cancelled told flag in event lines", () => {
  test("a malformed or missing told flag reads as unknown, not told us or no reply", () => {
    expect(describeEvent(row({ memberId: "a", told: "false" })).text).toContain("whether they told us is unknown");
    expect(describeEvent(row({ memberId: "a", told: {} })).text).toContain("whether they told us is unknown");
    expect(describeEvent(row({ memberId: "a" })).text).toContain("whether they told us is unknown");
  });
  test("recorded told and no-reply still render", () => {
    expect(describeEvent(row({ memberId: "a", told: true })).text).toContain("(told us)");
    expect(describeEvent(row({ memberId: "a", told: false })).text).toContain("(no reply to us)");
  });
});
