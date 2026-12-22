import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "review_refused", at: 0, payload }) as never;
describe("review refused decision and reason in event lines", () => {
  test("blank or missing decision and reason are stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Review action refused: unspecified decision (unspecified reason)");
    expect(describeEvent(row({ decision: "", reason: "  " })).text).toBe("Review action refused: unspecified decision (unspecified reason)");
    expect(describeEvent(row({ decision: "_", reason: "_" })).text).toBe("Review action refused: unspecified decision (unspecified reason)");
  });
  test("real decision and reason are unchanged", () => {
    expect(describeEvent(row({ decision: "approve", reason: "stale_snapshot" })).text).toBe("Review action refused: approve (stale snapshot)");
  });
});
