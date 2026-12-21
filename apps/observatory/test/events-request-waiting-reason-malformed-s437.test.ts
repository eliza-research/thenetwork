import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "request_result", at: 0, payload }) as never;
describe("request waiting reason in event lines", () => {
  test("malformed or blank reason reads as unspecified, not an object", () => {
    expect(describeEvent(row({ reason: {} })).text).toBe("Request waiting (unspecified)");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Request waiting (unspecified)");
  });
  test("well-formed reason still renders", () => {
    expect(describeEvent(row({ reason: "no_candidates_yet" })).text).toBe("Request waiting (no candidates yet)");
  });
});
