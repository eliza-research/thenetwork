import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_judgment", at: 0, payload }) as never;
describe("review-judgment verdict/reason in event lines", () => {
  test("malformed verdict reads as unspecified and malformed reason is dropped", () => {
    expect(describeEvent(row({ verdict: {}, reason: {} })).text).toBe("Review judge: unspecified");
    expect(describeEvent(row({ verdict: ["approve"], reason: 7 })).text).toBe("Review judge: unspecified");
    expect(describeEvent(row({ verdict: "  ", reason: "  " })).text).toBe("Review judge: unspecified");
    expect(describeEvent(row({ stale: true, verdict: {} })).text).toBe("Review judge read an older version (unspecified): read again");
  });
  test("well-formed verdict/reason still render", () => {
    expect(describeEvent(row({ verdict: "approve", reason: "none" })).text).toBe("Review judge: approve");
    expect(describeEvent(row({ verdict: "reject", reason: "too_vague" })).text).toBe("Review judge: reject (too vague)");
  });
});
