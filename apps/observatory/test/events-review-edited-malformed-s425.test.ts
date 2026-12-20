import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("review decision events", () => {
  test("malformed edited entries are not stated as edits", () => {
    const out = describeEvent({ type: "review_decision", at: 0, payload: { decision: "approve", edited: [{}, ["venue"], 7, "  "] } } as never);
    expect(out.text).toBe("Approved");
    expect(out.detail?.edited).toBeUndefined();
  });
  test("well-formed edited entries still read as edits", () => {
    const out = describeEvent({ type: "review_decision", at: 0, payload: { decision: "approve", edited: ["venue", {}] } } as never);
    expect(out.text).toBe("Approved with edits");
    expect(out.detail?.edited).toBe("venue");
  });
});
