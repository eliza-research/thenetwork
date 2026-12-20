import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_invalidated", at: 0, actor_id: "m1", payload }) as never;
describe("review-invalidated reason in event lines", () => {
  test("a malformed reason reads as unspecified", () => {
    expect(describeEvent(row({ reason: {} })).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
    expect(describeEvent(row({ reason: ["x"] })).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
    expect(describeEvent(row({ reason: 7 })).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
    expect(describeEvent(row({})).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
  });
  test("a well-formed reason still renders", () => {
    expect(describeEvent(row({ reason: "member_opted_out" })).text).toBe("Approved, then stopped on the re-check (member opted out): nobody contacted");
  });
});
