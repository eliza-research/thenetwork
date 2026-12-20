import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_decision", at: 0, payload }) as never;
describe("review-decision reviewer in event lines", () => {
  test("a malformed reviewer is not stated", () => {
    expect(describeEvent(row({ decision: "approve", reviewer: {} })).text).toBe("Approved");
    expect(describeEvent(row({ decision: "reject", reviewer: ["staff"] })).text).toBe("Rejected in review");
    expect(describeEvent(row({ decision: "approve", reviewer: 7 })).text).toBe("Approved");
    expect(describeEvent(row({ decision: "approve", reviewer: "  " })).text).toBe("Approved");
    expect(describeEvent(row({ decision: "approve" })).text).toBe("Approved");
  });
  test("a well-formed reviewer still renders", () => {
    expect(describeEvent(row({ decision: "approve", reviewer: "staff-1" })).text).toBe("Approved by staff-1");
  });
});
