import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "guard_blocked", at: 0, payload }) as never;
const base = { kind: "message", reasons: ["leak"] };
describe("guard-blocked fallback flag in event lines", () => {
  test("a malformed or missing fallback flag reads as unknown, not prepared or none", () => {
    expect(describeEvent(row({ ...base, fallback: "false" })).text).toContain("whether a replacement was prepared is unknown");
    expect(describeEvent(row({ ...base, fallback: {} })).text).toContain("whether a replacement was prepared is unknown");
    expect(describeEvent(row({ ...base })).text).toContain("whether a replacement was prepared is unknown");
  });
  test("recorded prepared and no-replacement still render", () => {
    expect(describeEvent(row({ ...base, fallback: true })).text).toContain("a generic replacement was prepared");
    expect(describeEvent(row({ ...base, fallback: false })).text).toContain("no replacement");
  });
});
