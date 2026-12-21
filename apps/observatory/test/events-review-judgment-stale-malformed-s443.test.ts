import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "review_judgment", at: 0, payload }) as never;
describe("review-judgment stale flag in event lines", () => {
  test("a malformed or missing stale flag reads as unknown, not older or current", () => {
    for (const payload of [{ verdict: "approve", stale: "false" }, { verdict: "approve", stale: {} }, { verdict: "approve" }]) {
      const e = describeEvent(row(payload));
      expect(e.text).toContain("whether it read an older version is unknown");
      expect(e.severity).not.toBe("good");
    }
  });
  test("recorded stale and current still render", () => {
    expect(describeEvent(row({ verdict: "approve", stale: true })).text).toContain("read an older version");
    const current = describeEvent(row({ verdict: "approve", stale: false }));
    expect(current.text).toContain("Review judge: approve");
    expect(current.severity).toBe("good");
  });
});
