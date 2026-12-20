import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "invariant_violation", at: 0, actor_id: "m1", payload }) as never;
describe("invariant rule in event lines", () => {
  test("a malformed rule reads as unspecified", () => {
    expect(describeEvent(row({ rule: {} })).text).toBe("Invariant violation: unspecified rule");
    expect(describeEvent(row({ rule: ["x"] })).text).toBe("Invariant violation: unspecified rule");
    expect(describeEvent(row({ rule: 7 })).text).toBe("Invariant violation: unspecified rule");
    expect(describeEvent(row({ rule: "  " })).text).toBe("Invariant violation: unspecified rule");
    expect(describeEvent(row({})).text).toBe("Invariant violation: unspecified rule");
  });
  test("a well-formed rule still renders", () => {
    expect(describeEvent(row({ rule: "double_booking" })).text).toBe("Invariant violation: double booking");
  });
});
