import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_refused", at: 0, actor_id: "m1", payload }) as never;
describe("review-refused decision and reason in event lines", () => {
  test("a malformed decision or reason reads as unspecified", () => {
    expect(describeEvent(row({ decision: {}, reason: {} })).text).toBe("Review action refused: unspecified (unspecified reason)");
    expect(describeEvent(row({ decision: ["approve"], reason: 7 })).text).toBe("Review action refused: unspecified (unspecified reason)");
    expect(describeEvent(row({ decision: "  ", reason: "" })).text).toBe("Review action refused: unspecified (unspecified reason)");
    expect(describeEvent(row({})).text).toBe("Review action refused: unspecified (unspecified reason)");
  });
  test("a well-formed decision and reason still render", () => {
    expect(describeEvent(row({ decision: "approve", reason: "already_sent" })).text).toBe("Review action refused: approve (already sent)");
  });
});
