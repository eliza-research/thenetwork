import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "age_resolved", at: 0, payload }) as never;
describe("age-resolved minor flag in event lines", () => {
  test("a malformed or missing minor flag reads as unknown, not under or over 18", () => {
    expect(describeEvent(row({ minor: "false" })).text).toBe("Age given: minor status unknown");
    expect(describeEvent(row({ minor: {} })).text).toBe("Age given: minor status unknown");
    expect(describeEvent(row({})).text).toBe("Age given: minor status unknown");
  });
  test("recorded minor and adult still render", () => {
    expect(describeEvent(row({ minor: true })).text).toBe("Age given: under 18 (single-player only)");
    expect(describeEvent(row({ minor: false })).text).toBe("Age given: 18 or over");
  });
});
