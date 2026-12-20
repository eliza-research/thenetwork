import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_queued", at: 0, actor_id: "m1", payload }) as never;
describe("review-queued origin in event lines", () => {
  test("a malformed origin reads as unspecified", () => {
    expect(describeEvent(row({ origin: {} })).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({ origin: ["x"] })).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({ origin: 7 })).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({ origin: "  " })).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({})).text).toBe("Queued for review (unspecified origin); nobody contacted");
  });
  test("a well-formed origin still renders, rerolled included", () => {
    expect(describeEvent(row({ origin: "safety_check" })).text).toBe("Queued for review (safety check); nobody contacted");
    expect(describeEvent(row({ origin: "safety_check", rerolled: true })).text).toBe("Re-rolled and queued for review (safety check); nobody contacted");
  });
});
