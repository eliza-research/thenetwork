import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "probe_started", at: 0, actor_id: "m1", payload }) as never;
describe("probe-started origin in event lines", () => {
  test("a malformed origin reads as unspecified", () => {
    expect(describeEvent(row({ origin: {} })).text).toBe("Availability check started (unspecified); no names yet");
    expect(describeEvent(row({ origin: ["x"] })).text).toBe("Availability check started (unspecified); no names yet");
    expect(describeEvent(row({ origin: 7 })).text).toBe("Availability check started (unspecified); no names yet");
    expect(describeEvent(row({ origin: "  " })).text).toBe("Availability check started (unspecified); no names yet");
    expect(describeEvent(row({})).text).toBe("Availability check started (unspecified); no names yet");
  });
  test("a well-formed origin still renders", () => {
    expect(describeEvent(row({ origin: "weekly_check" })).text).toBe("Availability check started (weekly check); no names yet");
  });
});
