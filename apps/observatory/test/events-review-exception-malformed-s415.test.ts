import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_exception", at: 0, actor_id: "m1", payload }) as never;
describe("review-exception verdict and reason in event lines", () => {
  test("a malformed verdict or reason reads as unspecified", () => {
    expect(describeEvent(row({ verdict: {}, reason: {} })).text).toBe("Held for staff: unspecified (unspecified reason); nobody contacted");
    expect(describeEvent(row({ verdict: ["needs_staff"], reason: 7 })).text).toBe("Held for staff: unspecified (unspecified reason); nobody contacted");
    expect(describeEvent(row({ verdict: "  ", reason: "" })).text).toBe("Held for staff: unspecified (unspecified reason); nobody contacted");
    expect(describeEvent(row({})).text).toBe("Held for staff: unspecified (unspecified reason); nobody contacted");
  });
  test("a well-formed verdict and reason still render", () => {
    expect(describeEvent(row({ verdict: "needs_staff", reason: "judge_error" })).text).toBe("Held for staff: needs staff (judge error); nobody contacted");
  });
});
