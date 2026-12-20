import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "proposal_skipped", at: 0, actor_id: "m1", payload }) as never;
describe("proposal skipped reason in event lines", () => {
  test("a malformed reason reads as unspecified", () => {
    expect(describeEvent(row({ reason: {} })).text).toBe("Not sent: unspecified reason");
    expect(describeEvent(row({ reason: ["x"] })).text).toBe("Not sent: unspecified reason");
    expect(describeEvent(row({ reason: 7 })).text).toBe("Not sent: unspecified reason");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Not sent: unspecified reason");
    expect(describeEvent(row({})).text).toBe("Not sent: unspecified reason");
  });
  test("a well-formed reason still renders", () => {
    expect(describeEvent(row({ reason: "no_candidates" })).text).toBe("Not sent: no candidates");
  });
});
