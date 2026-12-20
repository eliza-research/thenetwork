import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "opportunity_closed", at: 0, actor_id: "m1", payload }) as never;
describe("opportunity-closed reason in event lines", () => {
  test("a malformed reason reads as unspecified", () => {
    expect(describeEvent(row({ reason: {} })).text).toBe("Closed: unspecified reason");
    expect(describeEvent(row({ reason: ["x"] })).text).toBe("Closed: unspecified reason");
    expect(describeEvent(row({ reason: 7 })).text).toBe("Closed: unspecified reason");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Closed: unspecified reason");
    expect(describeEvent(row({})).text).toBe("Closed: unspecified reason");
  });
  test("a well-formed reason still renders", () => {
    expect(describeEvent(row({ reason: "no_candidates" })).text).toBe("Closed: no candidates");
  });
});
