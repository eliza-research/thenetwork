import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_decision", at: 0, payload }) as never;
describe("review reject reason in event lines", () => {
  test("malformed or blank reason is not stated, not an object", () => {
    expect(describeEvent(row({ decision: "reject", reason: {} })).text).toBe("Rejected in review");
    expect(describeEvent(row({ decision: "reject", reason: "  " })).text).toBe("Rejected in review");
  });
  test("well-formed reason still renders", () => {
    expect(describeEvent(row({ decision: "reject", reason: "not_a_match" })).text).toBe("Rejected in review (not a match)");
  });
});
