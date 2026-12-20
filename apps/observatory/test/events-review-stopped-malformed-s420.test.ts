import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_stopped", at: 0, payload }) as never;
describe("review-stopped reviewer in event lines", () => {
  test("a malformed reviewer is not stated", () => {
    expect(describeEvent(row({ by: {} })).text).toBe("Stopped by staff before the reveal");
    expect(describeEvent(row({ by: ["staff"] })).text).toBe("Stopped by staff before the reveal");
    expect(describeEvent(row({ by: 7 })).text).toBe("Stopped by staff before the reveal");
    expect(describeEvent(row({ by: "  " })).text).toBe("Stopped by staff before the reveal");
    expect(describeEvent(row({})).text).toBe("Stopped by staff before the reveal");
  });
  test("a well-formed reviewer still renders", () => {
    expect(describeEvent(row({ by: "staff-1" })).text).toBe("Stopped by staff before the reveal (staff-1)");
  });
});
