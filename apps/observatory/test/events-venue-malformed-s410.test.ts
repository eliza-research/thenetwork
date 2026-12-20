import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "venue", at: 0, actor_id: "m1", payload }) as never;
describe("venue name in event lines", () => {
  test("a malformed venue name reads as unknown", () => {
    expect(describeEvent(row({ venue: {} })).text).toBe("Venue: unknown");
    expect(describeEvent(row({ venue: 42 })).text).toBe("Venue: unknown");
    expect(describeEvent(row({ venue: "  " })).text).toBe("Venue: unknown");
    expect(describeEvent(row({})).text).toBe("Venue: unknown");
  });
  test("a well-formed venue still renders", () => {
    expect(describeEvent(row({ venue: "Cafe Luna" })).text).toBe("Venue: Cafe Luna");
  });
});
