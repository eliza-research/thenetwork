import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (type: string, payload: Record<string, unknown>) => ({ type, at: 0, actor_id: "m1", payload }) as never;
describe("profile-question reason in event lines", () => {
  test("a malformed reason reads as unspecified on both ask lines", () => {
    expect(describeEvent(row("ask_sent", { reason: {} })).text).toBe("Profile question sent (unspecified reason)");
    expect(describeEvent(row("ask_answered", { reason: ["weekly"] })).text).toBe("Profile question answered (unspecified reason)");
    expect(describeEvent(row("ask_sent", { reason: 7 })).text).toBe("Profile question sent (unspecified reason)");
    expect(describeEvent(row("ask_answered", { reason: "  " })).text).toBe("Profile question answered (unspecified reason)");
    expect(describeEvent(row("ask_sent", {})).text).toBe("Profile question sent (unspecified reason)");
  });
  test("a well-formed reason still renders", () => {
    expect(describeEvent(row("ask_sent", { reason: "weekly_checkin" })).text).toBe("Profile question sent (weekly checkin)");
    expect(describeEvent(row("ask_answered", { reason: "weekly_checkin" })).text).toBe("Profile question answered (weekly checkin)");
  });
});
