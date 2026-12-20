import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "probe_sent", at: 0, payload }) as never;
describe("probe-sent category in event lines", () => {
  test("a malformed category is not stated", () => {
    expect(describeEvent(row({ category: {} })).text).toBe("Probe sent");
    expect(describeEvent(row({ category: ["social"] })).text).toBe("Probe sent");
    expect(describeEvent(row({ category: 7 })).text).toBe("Probe sent");
    expect(describeEvent(row({ category: "  " })).text).toBe("Probe sent");
    expect(describeEvent(row({})).text).toBe("Probe sent");
  });
  test("a well-formed category still renders", () => {
    expect(describeEvent(row({ category: "social" })).text).toBe("Probe sent (social)");
  });
});
