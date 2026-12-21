import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "trust", at: 0, payload }) as never;
describe("trust reason in event lines", () => {
  test("malformed or blank reason reads as unspecified, not an object", () => {
    expect(describeEvent(row({ from: "ok", to: "watch", why: {} })).text).toBe("Trust OK → WATCH (unspecified)");
    expect(describeEvent(row({ from: "ok", to: "watch", why: "  " })).text).toBe("Trust OK → WATCH (unspecified)");
  });
  test("well-formed reason still renders", () => {
    expect(describeEvent(row({ from: "ok", to: "watch", why: "repeated_no_show" })).text).toBe("Trust OK → WATCH (repeated no show)");
  });
});
